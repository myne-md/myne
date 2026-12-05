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
  fontWeight: 600,
  color: "var(--fg-1)",
  textAlign: "center",
} as const;

export const SHEET_BODY = {
  marginTop: 8,
  fontSize: 14,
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
