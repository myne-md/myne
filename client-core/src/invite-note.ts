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

const MAX_INVITE_NOTE_CREATED_AT = 253402300799;

function formatInvitedOn(createdAt: number, language?: string): string | null {
  if (
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt) ||
    createdAt <= 0 ||
    createdAt > MAX_INVITE_NOTE_CREATED_AT
  ) {
    return null;
  }
  try {
    const date = new Date(createdAt * 1000);
    if (!Number.isFinite(date.getTime())) return null;
    const formatted = new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(date);
    if (!formatted || formatted === "Invalid Date") return null;
    return formatted;
  } catch {
    return null;
  }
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
  const date = formatInvitedOn(note.created_at, language);
  return {
    title,
    invitedOn: date ? t("invites.rowInvitedOn", { date }) : null,
  };
}
