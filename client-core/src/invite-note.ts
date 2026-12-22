// SPDX-License-Identifier: AGPL-3.0-only
// The shared display rule for an invite row's note (myne-md/myne#45): a sealed
// vault label plus creation time when the person identity is unlocked, and a
// generic title when there is no note or the note could not be opened.

export interface InviteNoteTextSource {
  note?: {
    vault_label: string;
    created_at: number;
  } | null;
}

export interface InviteRowText {
  title: string;
  invitedOn: string | null;
}

export function inviteRowText(
  invite: InviteNoteTextSource,
  t: (key: string, options?: Record<string, unknown>) => string,
  language?: string,
): InviteRowText {
  const note = invite.note;
  const label = note?.vault_label?.trim();
  const title = label ? label : t("invites.rowFallbackTitle");
  if (!note) return { title, invitedOn: null };
  const date = new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(
    new Date(note.created_at * 1000),
  );
  return { title, invitedOn: t("invites.rowInvitedOn", { date }) };
}
