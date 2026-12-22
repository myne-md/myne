// The shared invite-row display rule (myne-md/myne#45). The backend rejects
// out-of-range timestamps, and the renderer still declines to format one so a
// bad value can never reach Intl or take the row down.

import { describe, expect, it } from "vitest";

import { inviteRowText } from "@myne/client-core/invite-note";

const t = (key: string, options?: Record<string, unknown>): string =>
  options && "date" in options ? `${key}:${String(options.date)}` : key;

describe("inviteRowText", () => {
  it("renders the vault label and formatted date for a valid note", () => {
    const result = inviteRowText(
      {
        note: {
          vault_label: "  Shared research  ",
          created_at: 1_700_000_000,
        },
      },
      t,
      "en",
    );
    const date = new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(
      new Date(1_700_000_000 * 1000),
    );
    expect(result).toEqual({
      title: "Shared research",
      invitedOn: `invites.rowInvitedOn:${date}`,
    });
  });

  it("uses the fallback title and omits the date when the note is absent", () => {
    expect(inviteRowText({}, t, "en")).toEqual({
      title: "invites.rowFallbackTitle",
      invitedOn: null,
    });
    expect(inviteRowText({ note: null }, t, "en")).toEqual({
      title: "invites.rowFallbackTitle",
      invitedOn: null,
    });
  });

  it("keeps a valid label but omits an out-of-range timestamp", () => {
    const result = inviteRowText(
      {
        note: {
          vault_label: "  Lab vault  ",
          created_at: 253402300800,
        },
      },
      t,
      "en",
    );
    expect(result).toEqual({ title: "Lab vault", invitedOn: null });
  });

  it("keeps a valid label but omits a non-finite timestamp", () => {
    for (const createdAt of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        inviteRowText(
          { note: { vault_label: "Lab vault", created_at: createdAt } },
          t,
          "en",
        ),
      ).toEqual({ title: "Lab vault", invitedOn: null });
    }
  });

  it("omits a zero timestamp as well", () => {
    expect(
      inviteRowText(
        { note: { vault_label: "Lab vault", created_at: 0 } },
        t,
        "en",
      ),
    ).toEqual({ title: "Lab vault", invitedOn: null });
  });
});
