// @vitest-environment jsdom
//
// The template manager's create flow (myne-md/myne#820).
//
// Creating a template asks for a name instead of minting "Untitled template"
// in a proper modal dialog, and the created template is handed to `onOpenNote`
// (which `Editor.tsx` refreshes into the cache before opening — the other half
// of the #820 fix, covered by the open-bridge code it calls).

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const listTemplates = vi.hoisted(() => vi.fn());
const createTemplate = vi.hoisted(() => vi.fn());
const convertTemplateToNote = vi.hoisted(() => vi.fn());
const deleteTemplate = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  // Interpolates the one parameter the manager passes (`{{name}}` on the
  // left-behind message), so copy that drops the note's name reddens instead of
  // passing on a bare key.
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      typeof opts?.name === "string" ? `${key}(${opts.name})` : key,
  }),
}));
vi.mock("../../src/components/toast/toastStore", () => ({ toast }));
vi.mock("../../src/notes", async () => {
  // `TemplatesManager` matches the left-behind rejection with `instanceof`, so
  // the mock must hand back the REAL class. A stand-in class would make the
  // branch unreachable and the tests below would pass on the pre-fix tree, which
  // is the defect class they exist to catch.
  const { TemplateNoteLeftBehindError } = await import(
    "../../src/notes/templates"
  );
  return {
    listTemplates,
    createTemplate,
    convertTemplateToNote,
    deleteTemplate,
    TemplateNoteLeftBehindError,
  };
});

import { TemplatesManager } from "../../src/components/TemplatesManager";
import { TemplateNoteLeftBehindError } from "../../src/notes";
import {
  WorkspaceProvider,
  useWorkspace,
  type WorkspaceApi,
} from "../../src/notes/workspaceContext";

/** Renders `ui` inside a real `WorkspaceProvider` and hands back a live handle
 *  to the workspace API so a test can open a note and read the tab strips. */
function renderWithWorkspace(ui: ReactNode): { current: WorkspaceApi | null } {
  const api: { current: WorkspaceApi | null } = { current: null };
  function Probe() {
    api.current = useWorkspace();
    return null;
  }
  render(
    <WorkspaceProvider>
      <Probe />
      {ui}
    </WorkspaceProvider>,
  );
  return api;
}

/** Every note id still present in any pane's tab strip. */
function openNoteIds(
  leaves: Array<{ tabs: Array<{ kind: string; id: string }> }>,
): string[] {
  return leaves
    .flatMap((l) => l.tabs)
    .filter((t) => t.kind === "note")
    .map((t) => t.id);
}

beforeEach(() => {
  listTemplates.mockReset().mockResolvedValue([]);
  createTemplate.mockReset().mockResolvedValue("note-1");
  toast.mockReset();
});
afterEach(cleanup);

describe("TemplatesManager create flow", () => {
  it("asks for a name and creates the template with it", async () => {
    const onOpenNote = vi.fn();
    const onClose = vi.fn();
    render(<TemplatesManager open onClose={onClose} onOpenNote={onOpenNote} />);

    fireEvent.click(await screen.findByTestId("templates.new"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    const input = (await screen.findByTestId(
      "templates.new-name",
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Meeting note" } });
    fireEvent.click(screen.getByTestId("templates.new-create"));

    await waitFor(() =>
      expect(createTemplate).toHaveBeenCalledWith("Meeting note", ""),
    );
    expect(onOpenNote).toHaveBeenCalledWith("note-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("falls back to the default name when the field is left empty", async () => {
    const onOpenNote = vi.fn();
    render(
      <TemplatesManager open onClose={() => {}} onOpenNote={onOpenNote} />,
    );
    fireEvent.click(await screen.findByTestId("templates.new"));
    fireEvent.click(await screen.findByTestId("templates.new-create"));
    await waitFor(() =>
      expect(createTemplate).toHaveBeenCalledWith(
        "common.untitledtemplate",
        "",
      ),
    );
    expect(onOpenNote).toHaveBeenCalledWith("note-1");
  });

  it("does not create a second template while the first is in flight", async () => {
    let resolveCreate!: (id: string) => void;
    createTemplate.mockReturnValue(
      new Promise<string>((r) => {
        resolveCreate = r;
      }),
    );
    const onOpenNote = vi.fn();
    render(<TemplatesManager open onClose={() => {}} onOpenNote={onOpenNote} />);
    fireEvent.click(await screen.findByTestId("templates.new"));
    const create = screen.getByTestId("templates.new-create");
    // A double-click (or held Enter) inside one IPC round trip.
    fireEvent.click(create);
    fireEvent.click(create);
    expect(createTemplate).toHaveBeenCalledOnce();
    resolveCreate("note-1");
    await waitFor(() => expect(onOpenNote).toHaveBeenCalledWith("note-1"));
  });

  it("closes the create dialog on Escape without closing the pane", async () => {
    const onClose = vi.fn();
    render(<TemplatesManager open onClose={onClose} onOpenNote={() => {}} />);
    fireEvent.click(await screen.findByTestId("templates.new"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.keyDown(await screen.findByTestId("templates.new-name"), { key: "Escape" });
    // Back on the list step, the manager itself stays open.
    expect(screen.queryByTestId("templates.new-name")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows the shared rich empty state with one primary action", async () => {
    render(<TemplatesManager open onClose={() => {}} onOpenNote={() => {}} />);
    const empty = await screen.findByTestId("templates.empty");
    expect(empty.getAttribute("data-fill")).toBe("true");
    expect(empty.getAttribute("data-variant")).toBe("firstRun");
    // The empty state carries the only New template action until rows exist.
    expect(screen.getAllByTestId("templates.new")).toHaveLength(1);
  });

  it("surfaces a create failure inline instead of swallowing it", async () => {
    createTemplate.mockRejectedValue(new Error("boom"));
    const onOpenNote = vi.fn();
    const onClose = vi.fn();
    render(<TemplatesManager open onClose={onClose} onOpenNote={onOpenNote} />);
    fireEvent.click(await screen.findByTestId("templates.new"));
    fireEvent.click(await screen.findByTestId("templates.new-create"));
    expect(await screen.findByTestId("templates.error")).toBeTruthy();
    // The generic branch still asks for a retry, and a retry is safe here
    // because nothing was created: no refresh, no open, no toast.
    expect(screen.getByTestId("templates.error").textContent).toBe(
      "templates.manager.createFailed",
    );
    expect(listTemplates).toHaveBeenCalledTimes(1);
    expect(onOpenNote).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

// A create that failed AND could not be trashed leaves a live template behind
// (`TemplateNoteLeftBehindError`). The retry copy is wrong there: nothing was
// rolled back, so a retry mints a second template and the note the error names
// stays invisible. The fix refreshes, opens that note and says its name.
describe("TemplatesManager create that left its note behind", () => {
  it("refreshes, opens the existing note and names it instead of offering a retry", async () => {
    createTemplate.mockRejectedValue(
      new TemplateNoteLeftBehindError(
        "note-left-behind",
        new Error("no index record"),
        new Error("trash failed"),
      ),
    );
    const onOpenNote = vi.fn();
    const onClose = vi.fn();
    render(<TemplatesManager open onClose={onClose} onOpenNote={onOpenNote} />);

    fireEvent.click(await screen.findByTestId("templates.new"));
    const input = (await screen.findByTestId(
      "templates.new-name",
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Meeting note" } });
    fireEvent.click(screen.getByTestId("templates.new-create"));

    // The note that exists is opened, not re-created.
    await waitFor(() =>
      expect(onOpenNote).toHaveBeenCalledWith("note-left-behind"),
    );
    expect(onClose).toHaveBeenCalled();
    // The list is re-read, so the left-behind note is listed next time the
    // surface opens (initial load + this refresh).
    await waitFor(() => expect(listTemplates).toHaveBeenCalledTimes(2));
    // The message names the note and does not invite a retry. It rides the
    // toast store because opening the note replaces the manager's own tab.
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "templates.manager.createLeftBehind(Meeting note)",
        variant: "error",
        testId: "templates.left-behind",
      }),
    );
    expect(screen.queryByTestId("templates.error")).toBeNull();
    expect(screen.queryByText("templates.manager.createFailed")).toBeNull();
  });

  it("still opens the left-behind note when the refresh fails", async () => {
    listTemplates
      .mockReset()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("list failed"));
    createTemplate.mockRejectedValue(
      new TemplateNoteLeftBehindError(
        "note-left-behind",
        new Error("no index record"),
        new Error("trash failed"),
      ),
    );
    const onOpenNote = vi.fn();
    render(<TemplatesManager open onClose={() => {}} onOpenNote={onOpenNote} />);
    fireEvent.click(await screen.findByTestId("templates.new"));
    fireEvent.click(await screen.findByTestId("templates.new-create"));
    await waitFor(() =>
      expect(onOpenNote).toHaveBeenCalledWith("note-left-behind"),
    );
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ testId: "templates.left-behind" }),
    );
  });
});

// Deleting a template soft-trashes an ordinary note, and a template can be open
// in a pane (the row-open button). The delete must close that pane's tab, or the
// resident buffer's next autosave writes the pre-trash body back and returns the
// note from the trash (myne-md/myne#819). These drive the SURFACE, not
// `closeNoteEverywhere` directly, so removing the call reddens.
describe("TemplatesManager delete closes the note's pane tab", () => {
  it("closes the tab after a successful delete", async () => {
    listTemplates.mockResolvedValue([
      { noteUuid: "tpl-1", title: "Meeting", folder: null },
    ]);
    deleteTemplate.mockResolvedValue(undefined);
    const api = renderWithWorkspace(
      <TemplatesManager open onClose={() => {}} onOpenNote={() => {}} />,
    );
    act(() => api.current!.openInFocused("tpl-1"));
    // PIN the tab. The defect this guards is that a PINNED tab survived its
    // note's trash; an unpinned tab was already closed before the fix, so an
    // unpinned fixture passes on the pre-fix tree and guards nothing.
    act(() =>
      api.current!.setItemPinned(
        api.current!.focusedPaneId,
        { kind: "note", id: "tpl-1" },
        true,
      ),
    );
    expect(api.current!.leaves[0]?.tabs[0]?.pinned).toBe(true);
    expect(openNoteIds(api.current!.leaves)).toContain("tpl-1");

    fireEvent.click(await screen.findByTestId("templates.row-delete"));
    await waitFor(() => expect(deleteTemplate).toHaveBeenCalledWith("tpl-1"));
    await waitFor(() =>
      expect(openNoteIds(api.current!.leaves)).not.toContain("tpl-1"),
    );
  });

  it("keeps the tab when the delete fails (nothing was trashed)", async () => {
    listTemplates.mockResolvedValue([
      { noteUuid: "tpl-2", title: "Meeting", folder: null },
    ]);
    deleteTemplate.mockRejectedValue(new Error("boom"));
    const api = renderWithWorkspace(
      <TemplatesManager open onClose={() => {}} onOpenNote={() => {}} />,
    );
    act(() => api.current!.openInFocused("tpl-2"));
    act(() =>
      api.current!.setItemPinned(
        api.current!.focusedPaneId,
        { kind: "note", id: "tpl-2" },
        true,
      ),
    );

    fireEvent.click(await screen.findByTestId("templates.row-delete"));
    await waitFor(() => expect(deleteTemplate).toHaveBeenCalledWith("tpl-2"));
    // Give the rejected promise a beat to settle before asserting it stayed.
    await waitFor(() =>
      expect(openNoteIds(api.current!.leaves)).toContain("tpl-2"),
    );
  });
});
