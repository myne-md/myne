// @vitest-environment jsdom
//
// The attachments folder tree on the desktop (attachment folders).
//
// A folder is a place the library goes INTO: cards above the grid, a crumb to
// walk back out, one folder on screen at a time. The dropdown this replaces
// filtered a flat list, so a folder and its contents sat side by side.
//
// What is under test is the wiring: that a created folder lands in the ATTACHMENT
// folder set and never in the note folders, that a rename rewrites every path
// under it in one batch, and that delete is refused for a folder holding
// anything.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AttachmentsLibrary } from "../../src/components/attachments/AttachmentsLibrary";
import { SidebarStateProvider } from "../../src/notes/sidebarState";
import { catalogList, attachmentSetFolders, type CatalogEntry } from "../../src/lib/attachments";
import { referencingNotes } from "../../src/notes/attachmentRefs";
import { mutateAttachmentFolders } from "../../src/lib/prefs";

const prefs = vi.hoisted(() => ({ deliberate_attachment_folders: ["Invoices/"] as string[] }));

vi.mock("../../src/lib/prefs", () => ({
  mutateAttachmentFolders: vi.fn().mockResolvedValue(0),
}));
vi.mock("../../src/hooks/usePrefs", () => ({
  usePrefs: () => ({ prefs }),
}));
vi.mock("../../src/lib/attachments", () => ({
  catalogList: vi.fn(),
  attachmentImport: vi.fn(),
  attachmentDelete: vi.fn(),
  attachmentRename: vi.fn(),
  attachmentSetFolders: vi.fn().mockResolvedValue(undefined),
  attachmentReadExtractedText: vi.fn(),
  attachmentUnusedList: vi.fn(),
  attachmentCleanUnused: vi.fn(),
}));
vi.mock("../../src/notes/attachmentRefs", () => ({
  referencingNotes: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../src/editor/attachments/pdf-render", () => ({
  renderPdfFirstPage: vi.fn().mockReturnValue(new Promise(() => {})),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const mockedCatalog = vi.mocked(catalogList);
const mockedRefs = vi.mocked(referencingNotes);
const mockedSetFolders = vi.mocked(attachmentSetFolders);
const mockedPrefsWrite = vi.mocked(mutateAttachmentFolders);

const id = (n: string) => n.repeat(64).slice(0, 64);

const ENTRIES: CatalogEntry[] = [
  { id: id("a"), content_type: "image/png", folder: "Ders Notları/", created_at: 3, filename: "hafta-1.png", size: 10 },
  { id: id("b"), content_type: "image/png", folder: "Ders Notları/Hafta 2/", created_at: 2, filename: "hafta-2.png", size: 20 },
  { id: id("c"), content_type: "image/png", folder: "", created_at: 1, filename: "root.png", size: 30 },
];

function renderLibrary() {
  return render(
    <SidebarStateProvider>
      <AttachmentsLibrary />
    </SidebarStateProvider>,
  );
}

beforeEach(() => {
  prefs.deliberate_attachment_folders = ["Invoices/"];
  mockedRefs.mockResolvedValue([]);
  mockedSetFolders.mockResolvedValue(undefined);
  mockedPrefsWrite.mockResolvedValue(0);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the attachments folder tree", () => {
  it("shows the top-level folders as cards, count included", async () => {
    mockedCatalog.mockResolvedValue(ENTRIES);
    renderLibrary();

    const card = await screen.findByTestId("attachments.folder.Ders Notları/");
    // The count is the SUBTREE's: the folder holds no file of its own and still
    // totals the two filed under it.
    expect(card.textContent).toContain("Ders Notları");
    expect(card.textContent).toContain("2 files");
    // A folder prefs keeps alive while empty sits in the same grid.
    expect(screen.getByTestId("attachments.folder.Invoices/")).toBeTruthy();
    // Only the root's own files are listed beside them.
    expect(screen.getByText("root.png")).toBeTruthy();
    expect(screen.queryByText("hafta-1.png")).toBeNull();
    expect(screen.queryByTestId("attachments.breadcrumb")).toBeNull();
  });

  it("goes into a folder and back out through the crumb", async () => {
    mockedCatalog.mockResolvedValue(ENTRIES);
    renderLibrary();

    fireEvent.click(within(await screen.findByTestId("attachments.folder.Ders Notları/")).getByRole("button", { name: /Ders Notları/ }));
    await waitFor(() => expect(screen.getByText("hafta-1.png")).toBeTruthy());
    expect(screen.queryByText("root.png")).toBeNull();
    expect(screen.getByTestId("attachments.breadcrumb")).toBeTruthy();

    fireEvent.click(screen.getByTestId("attachments.breadcrumb-back"));
    await waitFor(() => expect(screen.getByText("root.png")).toBeTruthy());
    expect(screen.queryByTestId("attachments.breadcrumb")).toBeNull();
  });

  it("gives the folder block and the crumb the pane's own inset", async () => {
    // Both were flush: the folder cards sat against the toolbar's divider because
    // the gapless grid meant for the block UNDER the rule was applied to the block
    // above it, and the crumb is a sibling of the scroller so it inherited none of
    // the pane's padding (owner, 2026-12-09).
    mockedCatalog.mockResolvedValue(ENTRIES);
    renderLibrary();

    const card = await screen.findByTestId("attachments.folder.Invoices/");
    expect(card.parentElement?.style.paddingTop).toBe("var(--space-4)");

    fireEvent.click(
      within(await screen.findByTestId("attachments.folder.Ders Notları/")).getByRole("button", { name: /Ders Notları/ }),
    );
    await waitFor(() => expect(screen.getByText("hafta-1.png")).toBeTruthy());
    const crumb = screen.getByTestId("attachments.breadcrumb");
    expect(crumb.style.paddingTop).toBe("var(--space-3)");
    expect(crumb.style.paddingInline).toBe("var(--space-4)");
  });

  it("shows a case-variant spelling inside the folder it belongs to", async () => {
    mockedCatalog.mockResolvedValue([
      ...ENTRIES,
      { id: id("d"), content_type: "image/png", folder: "ders notları/", created_at: 4, filename: "hafta-3.png", size: 40 },
    ]);
    renderLibrary();

    // `ders notları/` and `Ders Notları/` are one folder (the tree folds case);
    // the card shows the first spelling seen, and the row must still be inside.
    fireEvent.click(within(await screen.findByTestId("attachments.folder.Ders Notları/")).getByRole("button", { name: /Ders Notları/ }));
    await waitFor(() => expect(screen.getByText("hafta-3.png")).toBeTruthy());
  });

  it("creates a folder in the ATTACHMENT set, never in the note folders", async () => {
    mockedCatalog.mockResolvedValue([]);
    renderLibrary();

    fireEvent.click(await screen.findByTestId("attachments.create-folder"));
    fireEvent.change(await screen.findByTestId("attachments.folder-draft"), { target: { value: "Travel" } });
    fireEvent.click(screen.getByTestId("attachments.folder-draft-save"));

    await waitFor(() =>
      expect(mockedPrefsWrite).toHaveBeenCalledWith({ add: ["Travel/"] }),
    );
  });

  it("renames a folder by rewriting every path under it in one batch", async () => {
    mockedCatalog.mockResolvedValue(ENTRIES);
    renderLibrary();

    fireEvent.click(await screen.findByTestId("attachments.folder-rename.Ders Notları/"));
    const input = await screen.findByTestId("attachments.folder-draft");
    fireEvent.change(input, { target: { value: "Dersler" } });
    fireEvent.click(screen.getByTestId("attachments.folder-draft-save"));

    await waitFor(() =>
      expect(mockedSetFolders).toHaveBeenCalledWith([
        { id: id("a"), folder: "Dersler/" },
        { id: id("b"), folder: "Dersler/Hafta 2/" },
      ]),
    );
    // The empty-folder set re-roots in the same act.
    expect(mockedPrefsWrite).toHaveBeenCalledWith({
      renamePrefix: [{ from: "Ders Notları/", to: "Dersler/" }],
    });
  });

  it("refuses to delete a folder that holds anything", async () => {
    mockedCatalog.mockResolvedValue(ENTRIES);
    renderLibrary();

    // An empty folder may go; a folder with files in it has the control, disabled.
    const empty = await screen.findByTestId("attachments.folder-delete.Invoices/");
    expect((empty as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(empty);
    await waitFor(() =>
      expect(mockedPrefsWrite).toHaveBeenCalledWith({ removePrefix: ["Invoices/"] }),
    );

    const full = screen.getByTestId("attachments.folder-delete.Ders Notları/");
    expect((full as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(full);
    // Still the one call from the empty folder: nothing cascaded.
    expect(mockedPrefsWrite).toHaveBeenCalledTimes(1);
  });
});
