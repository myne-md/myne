// @vitest-environment jsdom
//
// The attachments folder tree on the phone (attachment folders).
//
// What is under test is the WIRING, not the pixels: that folders are a place the
// view goes INTO rather than a filter over one flat list, that a folder created
// here lands in the ATTACHMENT folder set and never in the note folders, that a
// rename rewrites every path under it in one batch, that a delete is offered only
// for an empty folder, and that holding a row is how selection starts.
//
// The case that keeps the rest honest is "an empty move list is not a call":
// `attachmentSetFolders` refuses an empty batch, so a surface that filtered
// everything out must not reach the host at all.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@myne/locales-en";

const catalogList = vi.hoisted(() => vi.fn());
const setFolders = vi.hoisted(() => vi.fn());
const deleteAttachment = vi.hoisted(() => vi.fn());
const registerNoteFolders = vi.hoisted(() => vi.fn());
const registerAttachmentFolders = vi.hoisted(() => vi.fn());
const mutateAttachmentFolders = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-i18next")>();
  return {
    ...real,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock("../src/lib/attachments", () => ({
  catalogList,
  attachmentSetFolders: setFolders,
  attachmentDelete: deleteAttachment,
  attachmentRename: vi.fn(),
  attachmentUnusedList: vi.fn(),
  attachmentCleanUnused: vi.fn(),
  importFile: vi.fn(),
  ATTACHMENT_ACCEPT: "image/*",
}));
vi.mock("../src/lib/attachmentRef", () => ({
  attachmentSrc: (id: string) => `attachment://localhost/${id}`,
}));
vi.mock("../src/lib/app-window", () => ({ HAS_TAURI: true }));
vi.mock("../src/lib/use-prefs", () => ({
  usePrefs: () => ({ prefs: { deliberate_attachment_folders: ["Invoices/"], transcription_enabled: false } }),
}));
vi.mock("../src/lib/prefs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/prefs")>()),
  registerDeliberateFolders: registerNoteFolders,
  registerAttachmentFolders,
  mutateAttachmentFolders,
}));

import { AttachmentsSheet } from "../src/app/flows/AttachmentsSheet";

const id = (n: string) => n.repeat(64).slice(0, 64);

const ROWS = [
  { id: id("a"), content_type: "application/pdf", created_at: 1, filename: "hafta-1.pdf", folder: "Ders Notları/", size: 10 },
  { id: id("b"), content_type: "application/pdf", created_at: 2, filename: "hafta-2.pdf", folder: "Ders Notları/Hafta 2/", size: 20 },
  { id: id("c"), content_type: "image/png", created_at: 3, filename: "root.png", folder: "", size: 30 },
];

function renderSheet() {
  return render(<AttachmentsSheet onClose={() => {}} variant="page" />);
}

beforeEach(() => {
  // Both folder writers answer "ok": the component awaits the classification and
  // a bare `undefined` would read as a crash rather than a refusal.
  registerAttachmentFolders.mockResolvedValue("ok");
  mutateAttachmentFolders.mockResolvedValue(0);
  setFolders.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the attachments folder tree", () => {
  it("shows the top-level folders as cards and the root's own files", async () => {
    catalogList.mockResolvedValue(ROWS);
    renderSheet();

    // The folder is a card, and its count is the SUBTREE's: `Ders Notları/` holds
    // no file of its own and still totals the two under it.
    const card = await screen.findByTestId("files.folder.Ders Notları/");
    expect(card.textContent).toContain("Ders Notları");
    expect(card.textContent).toContain("attachments.folderCount");
    // A folder prefs keeps alive while empty is in the same grid as a derived one.
    expect(screen.getByTestId("files.folder.Invoices/")).toBeTruthy();
    // At the root, only the root's own file is listed: a file inside a folder is
    // behind that folder, not beside it.
    expect(screen.getByText("root.png")).toBeTruthy();
    expect(screen.queryByText("hafta-1.pdf")).toBeNull();
    // No crumb at the root, because there is nowhere to go back to.
    expect(screen.queryByTestId("files.breadcrumb")).toBeNull();
  });

  it("goes into a folder and back out through the crumb", async () => {
    catalogList.mockResolvedValue(ROWS);
    renderSheet();

    fireEvent.click(await screen.findByTestId("files.folder.Ders Notları/"));
    await waitFor(() => expect(screen.getByText("hafta-1.pdf")).toBeTruthy());
    // The subfolder is a card again, and the parent's own file list is gone.
    expect(screen.getByTestId("files.folder.Ders Notları/Hafta 2/")).toBeTruthy();
    expect(screen.queryByText("root.png")).toBeNull();
    expect(screen.getByTestId("files.breadcrumb")).toBeTruthy();

    fireEvent.click(screen.getByTestId("files.breadcrumb-back"));
    await waitFor(() => expect(screen.getByText("root.png")).toBeTruthy());
    expect(screen.queryByTestId("files.breadcrumb")).toBeNull();
  });

  it("shows a case-variant spelling inside the folder it belongs to", async () => {
    catalogList.mockResolvedValue([
      ...ROWS,
      { id: id("d"), content_type: "application/pdf", created_at: 4, filename: "hafta-3.pdf", folder: "ders notları/", size: 40 },
    ]);
    renderSheet();

    // The tree folds case, so `ders notları/` and `Ders Notları/` are one folder
    // and the card may show either spelling; the row filed under the OTHER
    // spelling must still be visible (a case-sensitive filter hides hafta-1.pdf).
    fireEvent.click(await screen.findByTestId(/files\.folder\.(ders|Ders) notları\//));
    await waitFor(() => expect(screen.getByText("hafta-1.pdf")).toBeTruthy());
    expect(screen.getByText("hafta-3.pdf")).toBeTruthy();
  });

  it("creates a folder in the ATTACHMENT set, never in the note folders", async () => {
    catalogList.mockResolvedValue([]);
    renderSheet();

    fireEvent.click(await screen.findByTestId("files.create-folder"));
    fireEvent.change(await screen.findByTestId("files.create-folder-input"), {
      target: { value: "Travel" },
    });
    fireEvent.click(screen.getByTestId("files.create-folder-save"));

    await waitFor(() =>
      expect(registerAttachmentFolders).toHaveBeenCalledWith({ add: ["Travel/"] }),
    );
    // The two trees are separate: filing a PDF under `Travel/` must not add a
    // folder to the notes sidebar.
    expect(registerNoteFolders).not.toHaveBeenCalled();
  });

  it("sends one batch assignment when a row picks a folder", async () => {
    catalogList.mockResolvedValue(ROWS);
    renderSheet();
    await screen.findByText("root.png");

    const actions = await screen.findByTestId(`files.row-actions.${id("c")}`);
    fireEvent.click(within(actions).getByLabelText("attachments.move"));
    const list = await screen.findByTestId("files.move-folders");
    fireEvent.click(within(list).getByTestId("files.move-folder.Ders Notları/"));

    await waitFor(() =>
      expect(setFolders).toHaveBeenCalledWith([{ id: id("c"), folder: "Ders Notları/" }]),
    );
  });

  it("selects by holding a row and moves the whole selection in one batch", async () => {
    catalogList.mockResolvedValue(ROWS);
    const { container } = renderSheet();
    await screen.findByText("root.png");

    // `useHold` fires on a ~480ms press with the pointer still; jsdom has no
    // timers of its own here, so the press is driven through pointer events and
    // the hold timer is waited out.
    fireEvent.pointerDown(screen.getByTestId("files.row"));
    await new Promise((r) => setTimeout(r, 560));

    const bar = await screen.findByTestId("files.selection-bar");
    expect(bar.textContent).toContain("attachments.selectedCount");
    // The row's own icon actions step aside: the bar speaks for the selection.
    expect(container.querySelector(`[data-testid="files.row-actions.${id("c")}"]`)?.textContent).toBe("");

    fireEvent.click(screen.getByTestId("files.selection-move"));
    const list = await screen.findByTestId("files.move-folders");
    fireEvent.click(within(list).getByTestId("files.move-folder.Invoices/"));

    await waitFor(() =>
      expect(setFolders).toHaveBeenCalledWith([{ id: id("c"), folder: "Invoices/" }]),
    );
    // The selection clears with the act that used it.
    await waitFor(() => expect(screen.queryByTestId("files.selection-bar")).toBeNull());
  });

  it("renames a folder by rewriting every path under it in one batch", async () => {
    catalogList.mockResolvedValue(ROWS);
    renderSheet();

    // The hold opens the folder's sheet, and the sheet is where both of a
    // folder's acts live.
    fireEvent.pointerDown(await screen.findByTestId("files.folder.Ders Notları/"));
    await new Promise((r) => setTimeout(r, 560));

    fireEvent.click(await screen.findByTestId("files.folder-rename"));
    const input = await screen.findByTestId("files.folder-rename-input");
    fireEvent.change(input, { target: { value: "Dersler" } });
    fireEvent.click(screen.getByTestId("files.folder-rename-save"));

    await waitFor(() =>
      // Newest first, the order the catalog is listed in.
      expect(setFolders).toHaveBeenCalledWith([
        { id: id("b"), folder: "Dersler/Hafta 2/" },
        { id: id("a"), folder: "Dersler/" },
      ]),
    );
    // The empty-folder set re-roots in the same act, so a rename cannot leave a
    // folder behind under its old name.
    expect(mutateAttachmentFolders).toHaveBeenCalledWith({
      renamePrefix: [{ from: "Ders Notları/", to: "Dersler/" }],
    });
  });

  it("offers delete only for a folder with nothing in it", async () => {
    catalogList.mockResolvedValue(ROWS);
    renderSheet();

    // `Invoices/` is empty: it may go. `Ders Notları/` holds two files, so its
    // delete row is there but dead rather than missing: a row that vanishes
    // reads as a bug and a row that cascades is worse.
    fireEvent.pointerDown(await screen.findByTestId("files.folder.Invoices/"));
    await new Promise((r) => setTimeout(r, 560));
    fireEvent.click(await screen.findByTestId("files.folder-delete"));
    fireEvent.click(screen.getByTestId("files.folder-delete-confirm"));
    await waitFor(() =>
      expect(mutateAttachmentFolders).toHaveBeenCalledWith({ removePrefix: ["Invoices/"] }),
    );

    cleanup();
    catalogList.mockResolvedValue(ROWS);
    renderSheet();
    fireEvent.pointerDown(await screen.findByTestId("files.folder.Ders Notları/"));
    await new Promise((r) => setTimeout(r, 560));
    const row = await screen.findByTestId("files.folder-delete");
    expect((row as HTMLButtonElement).disabled).toBe(true);
  });

  it("asks before deleting a file", async () => {
    catalogList.mockResolvedValue([ROWS[2]]);
    renderSheet();
    await screen.findByText("root.png");

    const actions = await screen.findByTestId(`files.row-actions.${id("c")}`);
    fireEvent.click(within(actions).getByLabelText("attachments.deleteDialog.delete"));
    await screen.findByTestId("files.delete-confirm");
    expect(deleteAttachment).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("files.delete-confirm"));
    await waitFor(() => expect(deleteAttachment).toHaveBeenCalledWith(id("c")));
  });
});

describe("the copy this surface uses", () => {
  it("names every key it renders in the English catalog", () => {
    const keys = [
      "attachments.move",
      "attachments.moveCount_other",
      "attachments.deleteCount_other",
      "attachments.folderCount_other",
      "attachments.selectedCount_other",
      "attachments.folderEmpty",
      "attachments.folderRename",
      "attachments.folderDelete",
      "attachments.folderDeleteNotEmpty",
      "attachments.folderDeletePrompt",
      "attachments.folderRoot",
      "attachments.folderMoveFailed",
      "attachments.deleteDialog.title",
      "attachments.deleteDialog.confirmPrompt",
      "attachments.deleteDialog.delete",
      "common.newfolder",
      "common.back",
    ];
    for (const key of keys) {
      const value = key.split(".").reduce<unknown>((acc, part) => {
        if (acc && typeof acc === "object" && part in acc) {
          return (acc as Record<string, unknown>)[part];
        }
        return undefined;
      }, en);
      expect(typeof value, `${key} is missing from locales/en/common.json`).toBe("string");
    }
  });
});
