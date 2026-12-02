// @vitest-environment jsdom
//
// The note-actions sheet's export row, per platform (myne-md/myne#97, story 4).
//
// What is under test is not the layout but an ABSENCE: Android has no
// HTML-to-PDF renderer (`pdf_export.rs`'s Android arm logs and returns), so the
// row could only ever be a tap that does nothing visible. It shipped anyway,
// which is the class this file closes: a control offered where the platform
// cannot honour it.
//
// The two cases are complements on purpose. Asserting only the Android absence
// would pass with the row deleted everywhere, which is the wrong fix — iOS still
// delivers the file through the share sheet.

import i18n from "@myne/i18n";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { NoteActionsSheet } from "../../src/app/flows/editor/sheets/NoteActionsSheet";
import { PlatformProvider, type Platform } from "../../src/formfactor/PlatformContext";

const EXPORT_ROW = "editor.note-menu-export-pdf";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

function renderOn(platform: Platform) {
  const noop = vi.fn();
  render(
    <PlatformProvider platform={platform}>
      <NoteActionsSheet
        stat="3 words"
        copied={false}
        busy={false}
        onClose={noop}
        onCopy={noop}
        onMove={noop}
        onHistory={noop}
        onTasks={noop}
        onExport={noop}
        onArchive={noop}
        onTrash={noop}
      />
    </PlatformProvider>,
  );
}

describe("the export-PDF row", () => {
  it("is absent on Android, where no renderer exists", () => {
    renderOn("android");
    expect(screen.queryByTestId(EXPORT_ROW)).toBeNull();
  });

  it("is present on iOS, where the share sheet delivers the file", () => {
    renderOn("ios");
    expect(screen.queryByTestId(EXPORT_ROW)).not.toBeNull();
  });
});
