// @vitest-environment jsdom
//
// The note-actions sheet's export row, per platform (myne-md/myne#97, story 4;
// ungated for Android by myne-md/myne#98).
//
// What is under test is a PRESENCE on both platforms. The row used to be hidden
// on Android because that platform had no HTML-to-PDF renderer, so a tap could
// only be a no-op; myne-md/myne#98 added the renderer
// (`tauri-plugin-pdf-export`'s committed Kotlin, driven from
// `pdf_export.rs`), so the row is offered everywhere and the tap reaches the same
// save picker the other exports use.
//
// Both cases are asserted together, in this direction, so a later change that
// re-gates Android fails here rather than shipping a tap that produces no file.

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
  it("is present on Android, where the native renderer landed", () => {
    renderOn("android");
    expect(screen.queryByTestId(EXPORT_ROW)).not.toBeNull();
  });

  it("is present on iOS, where the share sheet delivers the file", () => {
    renderOn("ios");
    expect(screen.queryByTestId(EXPORT_ROW)).not.toBeNull();
  });
});
