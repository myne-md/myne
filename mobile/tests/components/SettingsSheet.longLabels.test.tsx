// @vitest-environment jsdom
//
// Two long-label failures in the phone's Settings sheet, both caused by a hard
// width instead of a floor.
//
//   K36 — the header's Done action was a fixed `width: 60`. 60px is not a width
//         a localised label has: the Portuguese "Concluído" overruns it. Size to
//         the content, floor it at the old 60, and keep the title centred by
//         making the two side slots equal columns.
//   K47 — the theme segments were `flex: 1` with centred text and no `nowrap`,
//         so one long label wrapped to a second line and that segment towered
//         over its siblings. Localisation owns the strings, so the fix is layout:
//         one line per label, and the row scrolls rather than stacks.
//
// jsdom computes no layout, so these assert the DECLARATIONS that decide it —
// which is exactly where the two bugs were, and where a regression would put
// them back.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/hooks/useMemberVault", () => ({
  useMemberVault: () => "owner",
}));
vi.mock("../../src/lib/use-sync-status", () => ({
  useSyncStatus: () => ({
    status: null,
    reconciling: false,
    dismissReconcile: () => {},
    integrityAlert: false,
    syncNow: async () => {},
    busy: false,
  }),
}));
vi.mock("../../src/lib/use-prefs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/lib/use-prefs")>();
  return {
    ...real,
    usePrefs: () => ({ prefs: real.DEFAULT_PREFS, loading: false, error: false, reload: () => {} }),
  };
});
// Keys, not copy: an assertion then names the catalog entry instead of a string
// that can be reworded underneath it.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en", resolvedLanguage: "en" },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { SettingsSheet } from "../../src/app/flows/SettingsSheet";

// `__APP_VERSION__` is a `define` in `mobile/vite.config.ts`: present in a build
// and in the app, absent under Vitest, and the About row renders it.
beforeEach(() => {
  vi.stubGlobal("__APP_VERSION__", "0.14.0");
  vi.stubGlobal("__BUILD_COMMIT__", "unknown");
});

afterEach(cleanup);

function renderSheet() {
  render(<SettingsSheet vaultId={null} onClose={() => {}} onLock={() => {}} onDeleteVaultSuccess={() => {}} />);
}

describe("settings header action", () => {
  it("sizes Done to its label with the old 60px as a floor", () => {
    renderSheet();
    const done = screen.getByRole("button", { name: "common.done" });

    // The bug: a fixed width, which a longer translation overran.
    expect(done.style.width).toBe("");
    expect(done.style.minWidth).toBe("60px");
    // And the fix cannot turn into two lines.
    expect(done.style.whiteSpace).toBe("nowrap");
  });

  it("keeps the title in the middle of equal side columns", () => {
    renderSheet();
    const title = screen.getByTestId("settings.panel-title");
    // The header is the title's own row; a grid with `1fr` on both sides is what
    // keeps the title centred once Done is wider than the back slot.
    const header = title.parentElement as HTMLElement;
    expect(header.style.display).toBe("grid");
    expect(header.style.gridTemplateColumns).toContain("minmax(60px, 1fr)");
    // Left slot, title, Done — three columns for three children.
    expect(header.children.length).toBe(3);
  });
});

describe("appearance theme segments", () => {
  it("keeps each label on one line and lets the row scroll", () => {
    renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /settings\.shell\.panels\.appearance/ }));

    const segment = screen.getByRole("button", { name: "settings.appearance.theme.system" });
    expect(segment.style.whiteSpace).toBe("nowrap");
    // No segment may shrink below its label; the row scrolls instead.
    expect(segment.style.minWidth).toBe("max-content");
    const row = segment.parentElement as HTMLElement;
    expect(row.style.overflowX).toBe("auto");
  });
});
