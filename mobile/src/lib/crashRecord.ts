// The crash record's two commands, from the phone (defect K03).
//
// # What this is a twin of
//
// The desktop has carried the record since myne-md/myne#860, and `src/platform/
// diagnostics.ts` is its WebView half: `crashRecordState` and `crashRecordClear`
// over `plugin:diagnostics|crash_record_state` / `|crash_record_clear`. This file
// is the mobile half of the SAME two commands with the SAME reply shape, and the
// only difference is the command names: mobile has no `diagnostics` plugin (no
// file-log sink, no toggle, no report bundle, no folder to reveal), so the two
// are registered as application commands in `mobile/src-tauri/src/lib.rs` and
// invoked without a `plugin:` prefix. The Rust side is
// `mobile/src-tauri/src/logging/`, and its payload is the desktop's field for
// field, which is why `CrashState` here is written out rather than shared: the
// desktop module is a different crate's type, and this client's tsconfig cannot
// reach into `src/`.
//
// # What deliberately does not exist
//
// A read of the record's BYTES. The desktop's boundary is that no log content
// and no path crosses IPC (`src-tauri/src/plugins/diagnostics/mod.rs`): the
// record's payload is version, platform, crash time and a workspace-relative
// `file:line`, and the desktop hands it over only inside a report bundle written
// host-side to a destination the user picked. The phone has no bundle writer, so
// the surface reports that a record exists and when it was written, which is what
// makes its lifetime bounded and its existence visible. Adding a body command
// would be a new decision, not a wrapper.
//
// # It must not throw at the mount site
//
// Both wrappers reject like every other `invoke`. The caller that reads on mount
// is a settings panel, so it distinguishes "no record" (`null`) from "could not
// read" (a rejection) and renders the second one rather than folding it into the
// first, exactly as the desktop panel does.
//
// # The surface this feeds, which it documents here because the file it lives in
// # is under a comment-volume ratchet
//
// The row is rendered in Settings -> About by `CrashRecordRow` in
// `mobile/src/app/flows/SettingsSheet.tsx`, and the three things a reader of
// either file needs are stated once, here:
//
// 1. **Three states, and the third is not "no record".** `undefined` while the
//    read is in flight, `null` for "the host has no record", `"failed"` for a
//    refused read. Absent renders NOTHING (`"no crash"` is not a control). A
//    refused read renders its own line, because an absent row would be
//    indistinguishable from the host answering "no record", which is the one
//    thing a no-consent artefact's disclosure may not hide.
// 2. **The "read it" half is the row itself.** Its helper is
//    `settings.about.crashRecordHelper` with the date, i.e. the sentence that says
//    what the record holds, and a tap opens the EXISTING diagnostics block
//    (`setPanel("diagnostics")`), so there is no second diagnostics block to drift
//    from the first. Delete is the other half of the bound.
// 3. **A zero date is "present but unreadable", never "no crash".** The row's
//    formatter is `Intl.DateTimeFormat` with the desktop panel's exact options and
//    its exact zero rule, and falls back to `crashRecordDateUnknown`.
//
// No catalog key was added for this: every `settings.about.crashRecord*` key the
// row uses already exists in all catalogues because the desktop surface uses it.
//
// # Wiring, for the reader who lands here from the UI
//
// `crash_record_state` / `crash_record_clear` are registered as APPLICATION
// commands in `mobile/src-tauri/src/lib.rs` (`generate_handler!`) and granted by
// identifier in `mobile/src-tauri/permissions/crash-record.toml`, which
// `capabilities/default.json` references. The hook is installed in setup by
// `mobile/src-tauri/src/logging/mod.rs`, which also carries why the record's
// directory can only be resolved from there.

import { invoke } from "../platform/core";

/**
 * The record's state: when it was written, or `null` when there is none.
 *
 * Field-for-field the Rust `CrashState` and the desktop type, including the
 * snake_case key, because the payload is meant to be diffable across clients.
 */
export interface CrashState {
  /**
   * When the record was written, in whole seconds since the Unix epoch.
   *
   * `0` means the record EXISTS but could not be parsed. The host reports a
   * malformed record as present with an unknown date rather than as absent, so
   * callers must render `0` as "unreadable", never as "no crash" or as a real
   * date.
   */
  at_epoch_seconds: number;
}

/** The crash record's state, or `null` when there is none. */
export async function crashRecordState(): Promise<CrashState | null> {
  return await invoke<CrashState | null>("crash_record_state");
}

/**
 * Delete the crash record.
 *
 * Absent is success host-side, because the caller's intent is "no record", so a
 * rejection here means the delete genuinely failed.
 */
export async function crashRecordClear(): Promise<void> {
  await invoke<void>("crash_record_clear");
}
