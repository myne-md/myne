/**
 * The text and action geometry every bottom sheet's decision body shares.
 *
 * These four lived as private constants in `EditorFlow` and the same numbers
 * were then spelled by hand in three more sheets (the unlock flow's delete-vault
 * dialog, the attachments library's confirmations), which is how this file ended
 * up with a 50/r8 destructive button beside `Button`'s 52 and 48/r6. One exported
 * set, so "how tall is the destructive button on a bottom sheet" has one answer.
 */
export const SHEET_TITLE = {
  fontSize: 17,
  fontWeight: "var(--weight-semibold)",
  color: "var(--fg-1)",
  textAlign: "center",
} as const;

/**
 * The same title, left-aligned in a header row.
 *
 * A sheet with an action or two beside its name (the event composer, the graph
 * screen's settings) draws the heading as an `h2` that gives up its width to those
 * actions, so it is the same type in the same ink with the overflow trimmed
 * instead of centred. Spelled from `SHEET_TITLE` rather than beside it: the two
 * cannot drift apart into two title sizes.
 */
export const SHEET_HEADING = {
  ...SHEET_TITLE,
  margin: 0,
  flex: "1 1 auto",
  minWidth: 0,
  textAlign: "start",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
} as const;

export const SHEET_BODY = {
  marginTop: "var(--space-2)",
  fontSize: "var(--text-base)",
  lineHeight: 1.5,
  color: "var(--fg-3)",
  textAlign: "center",
} as const;

/**
 * The same paragraph in full ink, for a sheet whose body IS the decision rather
 * than reassurance about it: a delete sheet names what the user is agreeing to,
 * and that is what they read.
 */
export const SHEET_LEAD = { ...SHEET_BODY, color: "var(--fg-1)" } as const;

export const SHEET_ACTIONS = {
  marginTop: 18,
  display: "flex",
  flexDirection: "column",
  gap: 10,
} as const;

/**
 * A sheet's one-line field: the rename prompt and the new-folder name.
 *
 * Three sheets spelled this same thirteen-property box by hand (the AI history
 * sheet's rename, the attachment library's rename and its new folder), which is
 * the drift this file exists to stop — the third had already lost its top margin
 * to a wrapper.
 */
export const SHEET_FIELD = {
  marginTop: 14,
  width: "100%",
  height: 48,
  border: "1px solid var(--line-2)",
  borderRadius: 8,
  background: "var(--bg-1)",
  padding: "0 var(--control-pad-x)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-md)",
  color: "var(--fg-1)",
  outline: "none",
  boxSizing: "border-box",
} as const;
