// @vitest-environment jsdom
//
// The external-access section and its approval dialog
// (external-mcp-connection, myne-md/myne#923).
//
// The grant is a list of folders to LEAVE OUT, so what is worth asserting is
// where that model can go wrong quietly:
//
//   1. The counts on the approval screen are the HOST's, and the set the approval
//      writes is the set the host resolved. A dialog that re-derived the
//      exclusions from the picker would describe one grant and store another.
//   2. An empty exclusion set is the WHOLE VAULT, and the screen says so in
//      words. A blank picker that read as "share nothing" is the one misreading
//      this model introduces.
//   3. A connection approved under the retired allow-list model claims no reach
//      and offers the re-approval, because this build serves it nothing.
//   4. A folder created after approval is covered, so there is no "add what you
//      made since" row: its absence is the feature.
//   5. Revoking one connection leaves the others alone.
//
// The two statements that make the screen honest rather than decorative (a folder
// created later is shared; what the tool does with what it reads is outside Myne)
// are asserted as present, because a consent screen that omits one is the failure
// the PRD spends a paragraph on.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const {
  readMcpExternalAccess,
  readMcpGrantPreview,
  revokeMcpConnection,
  setMcpConnectionGrant,
  acceptMcpWriteRequest,
  acceptMcpReadRequest,
  dismissMcpWriteRequest,
} = vi.hoisted(() => ({
  readMcpExternalAccess: vi.fn(),
  readMcpGrantPreview: vi.fn(),
  revokeMcpConnection: vi.fn((_name: string) => Promise.resolve(true)),
  setMcpConnectionGrant: vi.fn(
    (
      _name: string,
      _excludedFolders: string[],
      _writeFolders: string[],
      _disabledVerbs: string[],
      _writeFollowsRead: boolean,
    ) => Promise.resolve(true),
  ),
  acceptMcpReadRequest: vi.fn((_connection: string, _folder: string) =>
    Promise.resolve(true),
  ),
  acceptMcpWriteRequest: vi.fn((_connection: string, _folder: string) =>
    Promise.resolve(true),
  ),
  dismissMcpWriteRequest: vi.fn(
    (_connection: string, _folder: string, _kind: "write" | "read") =>
      Promise.resolve(true),
  ),
}));

const { listFolderPathsMock } = vi.hoisted(() => ({
  listFolderPathsMock: vi.fn((): Promise<{ path: string; label: string }[]> => Promise.resolve([])),
}));

vi.mock("../../src/notes/listFolderPaths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/notes/listFolderPaths")>()),
  listFolderPaths: listFolderPathsMock,
}));

vi.mock("../../src/lib/mcp-access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/mcp-access")>()),
  readMcpExternalAccess,
  readMcpGrantPreview,
}));

vi.mock("../../src/lib/prefs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/prefs")>()),
  revokeMcpConnection,
  setMcpConnectionGrant,
  acceptMcpWriteRequest,
  acceptMcpReadRequest,
  dismissMcpWriteRequest,
}));

import { McpSection } from "../../src/components/settings/McpSection";

function connection(overrides: Record<string, unknown> = {}) {
  const base = {
    name: "claude-desktop",
    legacy: false,
    legacyFolders: [],
    excludedFolders: ["Private/"],
    grantExcludedFolders: ["Private/"],
    staleExcludedFolders: [],
    writeFolders: [],
    writeFollowsRead: false,
    approvedAt: 1_761_000_000,
    lastUsedAt: 1_761_000_600,
    noteCount: 12,
    folderCount: 4,
    tools: [
      { verb: "note_search", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "note_read", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "vault_list", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "vault_state", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "note_create", enabled: true, availableInBuild: true, isWrite: true },
      { verb: "note_append", enabled: true, availableInBuild: true, isWrite: true },
      { verb: "note_set_field", enabled: true, availableInBuild: true, isWrite: true },
      { verb: "note_move", enabled: true, availableInBuild: true, isWrite: true },
      { verb: "note_edit", enabled: true, availableInBuild: true, isWrite: true },
      // The four reads that joined in myne-md/myne#1077, in the host catalog's own
      // order, so the switch bank's fixture tracks what the door actually offers.
      { verb: "attachment_list", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "attachment_read", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "calendar_read", enabled: true, availableInBuild: true, isWrite: false },
      { verb: "view_list", enabled: true, availableInBuild: true, isWrite: false },
    ],
    ...overrides,
  };
  if (!("grantExcludedFolders" in overrides)) {
    base.grantExcludedFolders = base.excludedFolders;
  }
  return base;
}

function view(connections: unknown[], writeRequests: unknown[] = []) {
  return {
    connections,
    folders: ["", "Private/", "Projects/", "Projects/New/", "Work/"],
    noteCount: 40,
    writeRequests,
    readBudget: { notesPerWindow: 300, windowSeconds: 900 },
    toolCatalog: connection().tools,
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    connection: "claude-desktop",
    folder: "inbox/",
    requestedAt: 1_761_000_900,
    summary: "Shopping list",
    verb: "note_create",
    kind: "write",
    ...overrides,
  };
}

function renderSection(onShowToast: (message: string) => void = () => {}) {
  return render(<McpSection enabled onSetEnabled={() => {}} onShowToast={onShowToast} />);
}

beforeEach(() => {
  readMcpExternalAccess.mockResolvedValue(view([connection()]));
  readMcpGrantPreview.mockResolvedValue({
    noteCount: 40,
    folderCount: 4,
    excludedCount: 1,
    excludedFolders: ["Private/"],
    folders: ["", "Projects/", "Projects/New/", "Work/"],
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the external-access section", () => {
  it("reports what a connection may read, what it leaves out, and when it ran", async () => {
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.getByTestId("settings.mcp-read-scope").textContent).toContain(
      "12",
    );
    expect(screen.getByTestId("settings.mcp-write-scope").textContent).toContain(
      "nowhere",
    );
    expect(screen.getByTestId("settings.mcp-when").textContent).toContain(
      "Last used",
    );
  });

  it("states the write scope as a count, and never implies the rest", async () => {
    // The write grant is an ALLOW list, so the row has to state it. "May write in
    // 2 folders" and a bare "may write" are different promises: the second reads
    // as the whole vault to anyone who has just read the read-scope line.
    readMcpExternalAccess.mockResolvedValue(
      view([connection({ writeFolders: ["Projects/", "Work/"], folderCount: 4 })]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    const line = screen.getByTestId("settings.mcp-write-scope").textContent ?? "";
    // A count, not an inventory (hand test 2026-12-01): naming every writable
    // folder printed a paragraph longer than the panel, and the panel is where
    // the list is edited.
    expect(line).toContain("2");
    expect(line).not.toContain("Projects");
    expect(line).not.toContain("nowhere");
  });

  it("describes follows-read writes as covering root and future folders", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: [],
          writeFolders: [],
          writeFollowsRead: true,
          folderCount: 5,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    const line = screen.getByTestId("settings.mcp-write-scope").textContent ?? "";
    expect(line).toContain("every folder it can read");
    expect(line).toContain("vault root");
    expect(line).toContain("created later");
  });

  it("keeps an exact list limited to its selected folders even when root is included", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: [],
          writeFolders: ["", "Private/", "Projects/", "Projects/New/", "Work/"],
          writeFollowsRead: false,
          folderCount: 5,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    const line = screen.getByTestId("settings.mcp-write-scope").textContent ?? "";
    expect(line).not.toContain("created later");
    expect(line).toContain("5");
  });

  it("disambiguates two same-named folders via their full paths", async () => {
    listFolderPathsMock.mockResolvedValue([
      { path: "Work/Projects/", label: "  Projects" },
      { path: "Home/Projects/", label: "  Projects" },
    ]);
    readMcpExternalAccess.mockResolvedValue(
      view(
        [connection({ writeFolders: ["Work/Projects/", "Home/Projects/"] })],
        [request({ folder: "Work/Projects/" })],
      ),
    );
    renderSection();
    const card = await screen.findByTestId("settings.mcp-request");
    expect(card.textContent).toContain("Work/Projects");
  });

  it("prints the vault's own capitalisation, not the grant's stored form", async () => {
    // The grant states a folder in the form the host compares by; the vault states
    // it as the person typed it. A row that printed the first form showed a folder
    // the person has never seen spelled that way (hand test 2026-12-01).
    listFolderPathsMock.mockResolvedValue([{ path: "Work/Projects/", label: "  Projects" }]);
    readMcpExternalAccess.mockResolvedValue(
      view([], [request({ folder: "work/projects/" })]),
    );
    renderSection();
    const card = await screen.findByTestId("settings.mcp-request");
    // The label map is a read of its own, so the row prints the grant's form for
    // one tick before the vault's arrives.
    await waitFor(() => expect(card.textContent).toContain("Work/Projects"));
    expect(card.textContent).not.toContain("work/projects");
  });

  it("offers a queued out-of-scope write with what it wanted, and accepts it", async () => {
    // Task 13's surface: a write the host refused is not lost, it is a decision.
    // The row has to name the CONNECTION and the FOLDER, because accepting widens
    // exactly that one grant by exactly that one folder.
    readMcpExternalAccess.mockResolvedValue(
      view([connection()], [request()]),
    );
    renderSection();
    const card = await screen.findByTestId("settings.mcp-request");
    expect(card.textContent).toContain("claude-desktop");
    expect(card.textContent).toContain("inbox");
    expect(card.textContent).toContain("Shopping list");

    fireEvent.click(screen.getByTestId("settings.mcp-request-accept"));
    await waitFor(() =>
      expect(acceptMcpWriteRequest).toHaveBeenCalledWith(
        "claude-desktop",
        "inbox/",
      ),
    );
    // The decision is a prefs write, so the section re-reads rather than assuming
    // the row is gone.
    await waitFor(() => expect(readMcpExternalAccess).toHaveBeenCalledTimes(2));
  });

  it("dismisses a queued write without touching any grant", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([connection()], [request()]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-request");
    fireEvent.click(screen.getByTestId("settings.mcp-request-dismiss"));
    await waitFor(() =>
      expect(dismissMcpWriteRequest).toHaveBeenCalledWith(
        "claude-desktop",
        "inbox/",
        "write",
      ),
    );
    expect(acceptMcpWriteRequest).not.toHaveBeenCalled();
  });

  it("opens a waiting request as a dialog, and keeps it reachable after a close", async () => {
    // Owner, 2026-12-05: "o yukarıda çıkması yerine dialog olarak çıksa daha iyi
    // olur". A permission decision that blocks someone else's tool has to ARRIVE;
    // it should not sit below a description the user may be reading.
    readMcpExternalAccess.mockResolvedValue(view([connection()], [request()]));
    renderSection();

    const dialog = await screen.findByTestId("settings.mcp-requests-dialog");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(screen.getByTestId("settings.mcp-request")).toBeTruthy();

    // Closing is "not now", not "no": the request is still pending and the panel
    // still says so, with a control that reopens it.
    fireEvent.click(within(dialog).getAllByRole("button")[0]!);
    await waitFor(() =>
      expect(screen.queryByTestId("settings.mcp-requests-dialog")).toBeNull(),
    );
    expect(dismissMcpWriteRequest).not.toHaveBeenCalled();
    expect(acceptMcpWriteRequest).not.toHaveBeenCalled();
    expect(screen.getByTestId("settings.mcp-requests")).toBeTruthy();

    fireEvent.click(screen.getByTestId("settings.mcp-requests-open"));
    expect(await screen.findByTestId("settings.mcp-requests-dialog")).toBeTruthy();
    expect(screen.getByTestId("settings.mcp-request")).toBeTruthy();
  });

  it("says nothing about a queue when nothing is waiting", async () => {
    // The empty case is the ordinary one, and a card that said "0 writes waiting"
    // would be furniture a person learns to skip.
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.queryByTestId("settings.mcp-requests")).toBeNull();
  });

  it("says the whole vault when nothing is left out, rather than nothing", async () => {
    // The inversion this model can produce: an empty set is permission over
    // everything, and a row that rendered an empty list would read as the
    // opposite.
    readMcpExternalAccess.mockResolvedValue(
      view([connection({ excludedFolders: [], noteCount: 40 })]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.getByTestId("settings.mcp-read-scope").textContent).toContain(
      "whole vault",
    );
    expect(screen.queryByTestId("settings.mcp-excluded")).toBeNull();
  });

  it("reports a connection approved under the old model as needing re-approval", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          name: "editor-plugin",
          legacy: true,
          legacyFolders: ["Projects/"],
          excludedFolders: [],
          noteCount: 0,
          folderCount: 0,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.getByTestId("settings.mcp-read-scope").textContent).toContain(
      "older version",
    );
    expect(screen.getByTestId("settings.mcp-edit")).toBeTruthy();
    expect(screen.queryByTestId("settings.mcp-excluded")).toBeNull();
  });

  it("states what the read scope actually covers, and names no exclusion list", async () => {
    // A stale exclusion takes nothing out, and the row no longer renders the list
    // it named: the count is the EFFECT, so there is no sentence left that could
    // claim a protection a renamed folder does not give.
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: ["Private/", "Old/"],
          staleExcludedFolders: ["Old/"],
          noteCount: 12,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.getByTestId("settings.mcp-read-scope").textContent).toContain("12");
    expect(screen.queryByTestId("settings.mcp-stale")).toBeNull();
    expect(screen.queryByTestId("settings.mcp-excluded")).toBeNull();
  });

  it("has no row offering to add the folders created since approval", async () => {
    // There is nothing to add: the grant is a deny list, so a folder created
    // after approval is already covered. The absence is the feature, and this
    // assertion is what stops the row coming back as a "tidy-up".
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.queryByTestId("settings.mcp-delta")).toBeNull();
    expect(screen.queryByTestId("settings.mcp-delta-add")).toBeNull();
  });

  it("revokes one connection and leaves the other listed", async () => {
    readMcpExternalAccess
      .mockResolvedValueOnce(
        view([
          connection({ name: "claude-desktop" }),
          connection({ name: "lm-studio", excludedFolders: ["Work/"] }),
        ]),
      )
      // What the host answers after the revoke: one grant left.
      .mockResolvedValue(
        view([connection({ name: "lm-studio", excludedFolders: ["Work/"] })]),
      );
    renderSection();
    await screen.findAllByTestId("settings.mcp-connection");
    fireEvent.click(screen.getAllByTestId("settings.mcp-revoke")[0]);
    await waitFor(() =>
      expect(revokeMcpConnection).toHaveBeenCalledWith("claude-desktop"),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("settings.mcp-connection")).toHaveLength(1),
    );
    expect(screen.getByTestId("settings.mcp-read-scope")).toBeTruthy();
  });
});

describe("the approval dialog", () => {
  it("walks the three steps and approves with the scope the person chose", async () => {
    readMcpGrantPreview.mockResolvedValue({
      noteCount: 412,
      folderCount: 38,
      excludedCount: 0,
      excludedFolders: [],
      folders: ["", "Projects/", "Work/"],
    });
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));

    // Step 1 is the client cards, and all six are offered at once: the grid is
    // three across and two down, so nothing hides behind a "show more".
    await screen.findByTestId("settings.mcp-step-clients");
    expect(screen.getAllByTestId("settings.mcp-client")).toHaveLength(6);

    fireEvent.click(screen.getAllByTestId("settings.mcp-client")[0]);
    // Step 2 carries that client's own shape and its config path.
    await screen.findByTestId("settings.mcp-step-config");
    expect(screen.getByTestId("settings.mcp-snippet").textContent).toContain("mcpServers");
    expect(screen.getByTestId("settings.mcp-config-path").textContent).toContain(
      "claude_desktop_config.json",
    );
    // The name is a label rather than a credential, and the step says so once.
    expect(screen.getByTestId("settings.mcp-name-claim").textContent).toContain(
      "not a password",
    );
    fireEvent.click(screen.getByTestId("settings.mcp-flow-next"));

    // Step 3 asks one question: the whole vault, or a list of folders. The default
    // is the whole vault, which is the answer that needs no folder knowledge, and
    // the list beside it then means the folders to LEAVE OUT rather than a set to
    // opt into one at a time.
    await screen.findByTestId("settings.mcp-step-scope");
    expect(screen.getByTestId("settings.mcp-whole-vault").getAttribute("data-whole-vault")).toBe(
      "true",
    );
    expect(screen.getByTestId("settings.mcp-scope-line").textContent).toContain(
      "Every folder it can read",
    );
    expect(screen.getByTestId("settings.mcp-scope-line").textContent).toContain(
      "folders you create later",
    );
    // Whole-vault-off: the counted paragraph renders the plural scopeLine, so
    // the new two-sentence wording must reach the screen (not the retired
    // three-clause text).
    fireEvent.click(screen.getByTestId("settings.mcp-whole-vault-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("settings.mcp-scope-line").textContent).toContain(
        "Writes are limited to the folders you name",
      ),
    );
    fireEvent.click(screen.getByTestId("settings.mcp-whole-vault-toggle"));
    // The picker is in the flow, not folded behind a row (hand test 2026-12-01).
    expect(screen.getByTestId("settings.mcp-access-picker")).toBeTruthy();
    // The switches are the host's catalog, and every one of them is a verb this
    // build serves. The bank once carried a row that could be turned on and then
    // answered version skew, which `mcp/src/surface_test.rs` now makes impossible.
    const toolRows = screen.getAllByTestId("settings.mcp-tool");
    expect(toolRows).toHaveLength(13);
    // Not one row is disabled, because not one row is a verb this build cannot
    // serve: `mcp/src/surface_test.rs` makes the advertised-and-unserved state
    // unreachable.
    for (const row of toolRows) {
      const verb = row.getAttribute("data-verb") as string;
      expect(
        (screen.getByTestId(`settings.mcp-tool-${verb}`) as HTMLInputElement).disabled,
      ).toBe(false);
    }

    // Leave one folder out, which under this reading is the exclusion list. The
    // choosing happens in the picker's own dialog (hand test 2026-12-01): open it,
    // narrow it, tick, Done.
    // **The summary describes the set the chips do** (review of hand-test sweep,
    // 2026-12-01): whole-vault mode means the list is the EXCLUSION set, so the
    // sentence has to count it. A fixed "None left out" approved a grant that
    // withheld a folder under the words of a grant that withheld none.
    expect(
      screen.getByTestId("settings.mcp-access-picker-summary").textContent,
    ).toContain("None left out");
    fireEvent.click(screen.getByTestId("settings.mcp-access-picker-open"));
    fireEvent.change(screen.getByTestId("settings.mcp-folder-tree-search"), {
      target: { value: "Private" },
    });
    const leaveOut = screen
      .getAllByTestId("settings.mcp-folder-tree-option")
      .find((node) => node.getAttribute("data-value") === "Private/");
    fireEvent.click(leaveOut!);
    fireEvent.click(screen.getByTestId("settings.mcp-folder-tree-done"));
    expect(
      screen.getByTestId("settings.mcp-access-picker-summary").textContent,
    ).toContain("1 folder left out");
    fireEvent.click(screen.getByTestId("settings.mcp-tool-note_edit"));
    await waitFor(() =>
      expect(
        (screen.getByTestId("settings.mcp-approve") as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    // Whole-vault mode carries no exact write list: writes follow every readable
    // folder, while the per-tool write switch stays an independent decision.
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      ["Private/"],
      [],
      ["note_edit"],
      true,
    );
  });

  it("marks the steps already behind the person as done", async () => {
    // The strip has to answer "where am I" without reading three titles: a step
    // that is finished carries a check and `data-done`, the current one carries
    // `aria-current`, and the ones ahead carry neither.
    readMcpExternalAccess.mockResolvedValue(view([]));
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));

    await screen.findByTestId("settings.mcp-step-clients");
    expect(screen.getByTestId("settings.mcp-step-1").getAttribute("aria-current")).toBe("step");
    expect(screen.getByTestId("settings.mcp-step-1").hasAttribute("data-done")).toBe(false);

    fireEvent.click(screen.getAllByTestId("settings.mcp-client")[0]);
    await screen.findByTestId("settings.mcp-step-config");

    expect(screen.getByTestId("settings.mcp-step-1").getAttribute("data-done")).toBe("true");
    expect(screen.getByTestId("settings.mcp-step-2").getAttribute("aria-current")).toBe("step");
    expect(screen.getByTestId("settings.mcp-step-3").hasAttribute("data-done")).toBe(false);
  });

  it("goes back to a step already walked, and never forward past one", async () => {
    readMcpExternalAccess.mockResolvedValue(view([]));
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    await screen.findByTestId("settings.mcp-step-clients");

    // On step 1 nothing is behind you, so no step in the strip is a way forward.
    expect((screen.getByTestId("settings.mcp-step-3") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getAllByTestId("settings.mcp-client")[0]);
    await screen.findByTestId("settings.mcp-step-config");

    // Step 1 is walkable now, and step 3 still is not: it decides what the grant
    // covers, so it cannot be reached before step 2 has been answered.
    expect((screen.getByTestId("settings.mcp-step-2") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("settings.mcp-step-1"));
    await screen.findByTestId("settings.mcp-step-clients");
  });

  it("picks folders in the picker's own tree, and holds the chosen set as chips", async () => {
    readMcpExternalAccess.mockResolvedValue(view([]));
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    await screen.findByTestId("settings.mcp-step-clients");
    fireEvent.click(screen.getAllByTestId("settings.mcp-client")[0]);
    await screen.findByTestId("settings.mcp-step-config");
    fireEvent.click(screen.getByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");

    // The step states the scope and holds the chips; the tree is one click away.
    const box = await screen.findByTestId("settings.mcp-access-picker");
    expect(box.querySelector('[data-testid="settings.mcp-access-picker-chips"]')).toBeNull();
    fireEvent.click(screen.getByTestId("settings.mcp-access-picker-open"));
    // The SAME dialog swaps its content: the step's fields are gone, the tree is
    // here, and no second card is stacked over the first.
    expect(screen.queryByTestId("settings.mcp-step-scope")).toBeNull();
    expect(screen.queryByTestId("settings.mcp-flow-modal-dialog")).toBeNull();
    // The whole tree is there before anything is typed, which is what a bare
    // filter field could not offer.
    expect(screen.getAllByTestId("settings.mcp-folder-tree-option").length).toBeGreaterThan(1);

    fireEvent.change(screen.getByTestId("settings.mcp-folder-tree-search"), {
      target: { value: "Priv" },
    });
    const option = screen
      .getAllByTestId("settings.mcp-folder-tree-option")
      .find((node) => node.getAttribute("data-value") === "Private/");
    expect(option).toBeTruthy();
    fireEvent.click(option!);
    fireEvent.click(screen.getByTestId("settings.mcp-folder-tree-done"));

    // Back on the step, with the choice held as a chip you can take back.
    expect(screen.getByTestId("settings.mcp-access-picker-chip").textContent).toContain(
      "Private",
    );
    expect(screen.queryByTestId("settings.mcp-folder-tree-results")).toBeNull();
  });

  it("puts the tree back when the picker is cancelled", async () => {
    readMcpExternalAccess.mockResolvedValue(view([]));
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    await screen.findByTestId("settings.mcp-step-clients");
    fireEvent.click(screen.getAllByTestId("settings.mcp-client")[0]);
    await screen.findByTestId("settings.mcp-step-config");
    fireEvent.click(screen.getByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");

    fireEvent.click(screen.getByTestId("settings.mcp-access-picker-open"));
    const option = (
      await screen.findAllByTestId("settings.mcp-folder-tree-option")
    ).find((node) => node.getAttribute("data-value") === "Private/");
    fireEvent.click(option!);
    fireEvent.click(screen.getByTestId("settings.mcp-folder-tree-cancel"));

    // Cancelled means nothing changed: the draft is the dialog's, not the step's.
    expect(screen.queryByTestId("settings.mcp-access-picker-chip")).toBeNull();
  });

  it("keeps the longer account behind the row's question mark", async () => {
    // The surface's copy says five things; the rest of what a person needs to
    // know sits one click away on the row's own disclosure, not on a second
    // hand-rolled panel.
    renderSection();
    const trigger = await screen.findByTestId("settings.mcp-enable-explain");
    // Collapsed it is in the document and named by the row, so assistive tech
    // reads it without a click; `data-open` is what "opened" means.
    expect(
      screen.getByTestId("settings.mcp-enable-explanation").getAttribute("data-open"),
    ).toBeNull();
    fireEvent.click(trigger);
    await waitFor(() =>
      expect(
        screen.getByTestId("settings.mcp-enable-explanation").getAttribute("data-open"),
      ).toBe("true"),
    );
  });

  it("reaches Approve even when the host cannot answer with a count", async () => {
    // The defect this rework fixes: the previous screen disabled its accept while
    // the count was missing and left it disabled for good after a failed read, so
    // the person read "choose folders before I will let you approve" from a
    // screen that never said so. The host resolves the exclusion set at the
    // write, so a missing count costs the number and nothing else.
    readMcpGrantPreview.mockRejectedValue(new Error("host is busy"));
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    fireEvent.click((await screen.findAllByTestId("settings.mcp-client"))[0]);
    fireEvent.click(await screen.findByTestId("settings.mcp-flow-next"));

    const scope = await screen.findByTestId("settings.mcp-scope-line");
    await waitFor(() => expect(scope.textContent).toContain("create later"));
    expect(scope.textContent).toContain("writable");
    expect(scope.textContent).toContain("vault root");
    expect(
      (screen.getByTestId("settings.mcp-approve") as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      [],
      [],
      [],
      true,
    );
  });

  it("grants the whole vault by default, with an empty exclusion set", async () => {
    // The consent screen asks one question, and its default answer is the vault:
    // requiring the person to tick forty folders before the tool works teaches
    // them to click through the one screen that matters. The exclusion list beside
    // it is empty until they use it, and the grant says so rather than naming
    // every folder (myne-md/myne#1077, task 19).
    readMcpExternalAccess.mockResolvedValue(view([]));
    readMcpGrantPreview.mockResolvedValue({
      noteCount: 40,
      folderCount: 4,
      excludedCount: 0,
      excludedFolders: [],
      folders: ["", "Private/", "Projects/", "Projects/New/", "Work/"],
    });
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    fireEvent.click((await screen.findAllByTestId("settings.mcp-client"))[0]);
    fireEvent.click(await screen.findByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");

    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    const [name, excluded, write, , followsRead] = setMcpConnectionGrant.mock.calls[0];
    expect(name).toBe("claude-desktop");
    expect(excluded).toEqual([]);
    expect(write).toEqual([]);
    expect(followsRead).toBe(true);
  });

  it("approves the default whole-vault connection when a folder is AI-excluded", async () => {
    // The quiet AI/CLI exclusions still narrow the host's read scope at call
    // time. The approval carries follows-read rather than accidentally freezing
    // the preview's current folders into an exact write list.
    readMcpExternalAccess.mockResolvedValue(view([]));
    readMcpGrantPreview.mockResolvedValue({
      noteCount: 40,
      folderCount: 3,
      excludedCount: 1,
      excludedFolders: ["Private/"],
      folders: ["", "Projects/", "Projects/New/", "Work/"],
    });
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    fireEvent.click((await screen.findAllByTestId("settings.mcp-client"))[0]);
    fireEvent.click(await screen.findByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");

    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    const [name, excluded, write, , followsRead] = setMcpConnectionGrant.mock.calls[0];
    expect(name).toBe("claude-desktop");
    expect(excluded).toEqual([]);
    expect(write).toEqual([]);
    expect(followsRead).toBe(true);
  });

  it("does not submit a previous flow's readable set when opening a second flow", async () => {
    // A stale preview from a previous connection must not leak into a new one.
    // Whole-vault follows-read submits no preview-derived exact list at all.
    readMcpExternalAccess.mockResolvedValue(view([]));
    readMcpGrantPreview
      .mockResolvedValueOnce({
        noteCount: 40,
        folderCount: 1,
        excludedCount: 0,
        excludedFolders: [],
        folders: ["", "Old/"],
      })
      .mockResolvedValueOnce({
        noteCount: 40,
        folderCount: 1,
        excludedCount: 0,
        excludedFolders: [],
        folders: ["", "New/"],
      });
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    // First flow: open, advance, then close without approving.
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    fireEvent.click((await screen.findAllByTestId("settings.mcp-client"))[0]);
    fireEvent.click(await screen.findByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");
    fireEvent.click(screen.getByTestId("settings.mcp-flow-modal-close"));
    // Second flow.
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    fireEvent.click((await screen.findAllByTestId("settings.mcp-client"))[0]);
    fireEvent.click(await screen.findByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");
    await waitFor(() =>
      expect(
        (screen.getByTestId("settings.mcp-approve") as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    const [, , write, , followsRead] = setMcpConnectionGrant.mock.calls[0];
    expect(write).toEqual([]);
    expect(followsRead).toBe(true);
  });

  it("shows the switch bank on a vault that has never approved a connection", async () => {
    // First run: no stored row to read a catalog from, and an empty switch bank
    // here would be a blank decision on the one screen a new user sees.
    readMcpExternalAccess.mockResolvedValue(view([]));
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    fireEvent.click((await screen.findAllByTestId("settings.mcp-client"))[0]);
    fireEvent.click(await screen.findByTestId("settings.mcp-flow-next"));
    await screen.findByTestId("settings.mcp-step-scope");
    expect(screen.getAllByTestId("settings.mcp-tool")).toHaveLength(13);
  });

  it("offers the raw command behind the other-clients disclosure", async () => {
    renderSection();
    await screen.findByTestId("settings.mcp-add");
    fireEvent.click(screen.getByTestId("settings.mcp-add"));
    await screen.findByTestId("settings.mcp-step-clients");
    expect(screen.queryByTestId("settings.mcp-generic-command")).toBeNull();
    fireEvent.click(screen.getByTestId("settings.mcp-other-clients-toggle"));
    expect(screen.getByTestId("settings.mcp-generic-command").textContent).toContain(
      "MYNE_MCP_CONNECTION=myne",
    );
  });

  it("renders a read request with its own sentence and accepts it as a read", async () => {
    // The two kinds move the grant in opposite directions, so the card has to say
    // which one it is and the accept has to call the matching command.
    readMcpExternalAccess.mockResolvedValue(
      view([connection()], [request({ kind: "read", verb: "note_search", folder: "Private/" })]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-request");
    expect(screen.getByTestId("settings.mcp-request").getAttribute("data-kind")).toBe("read");
    fireEvent.click(screen.getByTestId("settings.mcp-request-accept"));
    await waitFor(() =>
      expect(acceptMcpReadRequest).toHaveBeenCalledWith("claude-desktop", "Private/"),
    );
    expect(acceptMcpWriteRequest).not.toHaveBeenCalled();
  });
  it("starts a re-approval from what the grant may already read, not from its write side", async () => {
    // The one access list is the READABLE set. Seeding it from `write_folders` was the
    // regression this test now pins the other way: every grant the previous dialog
    // approved writes nowhere, so one click on Edit then Approve narrowed a
    // whole-vault connection to the vault root, and every later call answered
    // out-of-scope. This fixture may read everything except Private/, so the step
    // opens holding exactly that, and approving it again changes nothing.
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    await waitFor(() => expect(readMcpGrantPreview).toHaveBeenCalledWith(["Private/"]));

    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    // The verb this build cannot dispatch is NOT written into the grant: it was never
    // the person's choice, and persisting it would silently switch the verb off for
    // every build that implements it later.
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      ["Private/"],
      ["Projects/", "Projects/New/", "Work/"],
      ["note_create", "note_append", "note_set_field", "note_move", "note_edit"],
      false,
    );
  });

  it("keeps a whole-vault follows-read grant in whole-vault mode when editing", async () => {
    // A follows-read grant may leave a folder out and still write everywhere it
    // can read; opening it as an explicit folder list would revoke root and
    // future-folder writes on re-approval.
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: ["Private/"],
          writeFolders: [],
          writeFollowsRead: true,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    expect(
      screen.getByTestId("settings.mcp-whole-vault").getAttribute("data-whole-vault"),
    ).toBe("true");
    await waitFor(() => expect(readMcpGrantPreview).toHaveBeenCalledWith(["Private/"]));
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      ["Private/"],
      [],
      [],
      true,
    );
  });

  it("seeds an edit from the grant's own exclusions, not the quiet AI and CLI union", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: ["Private/", "Work/"],
          grantExcludedFolders: ["Private/"],
          writeFolders: [],
          writeFollowsRead: true,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    await waitFor(() => expect(readMcpGrantPreview).toHaveBeenCalledWith(["Private/"]));
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      ["Private/"],
      [],
      [],
      true,
    );
  });

  it("keeps a quiet exclusion out of an explicit-mode grant's readable and write seed", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: ["Private/", "Work/"],
          grantExcludedFolders: ["Private/"],
          writeFolders: ["Projects/", "Projects/New/"],
          writeFollowsRead: false,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    await waitFor(() => expect(readMcpGrantPreview).toHaveBeenCalledWith(["Private/"]));
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    // Work/ is only quiet-excluded at the host: it must not enter the explicit
    // readable/write seed, and it must not be folded into the grant's stored
    // exclusions on re-approval.
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      ["Private/"],
      ["Projects/", "Projects/New/"],
      [],
      false,
    );
  });

  it("keeps a legacy grant read-only through a re-approval", async () => {
    // The host serves a legacy grant as "writes nowhere". The one access list cannot
    // say that by itself, so every write verb starts switched off and the person has
    // to switch one on for the re-approval to grant the write half.
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          legacy: true,
          legacyFolders: ["Projects/"],
          excludedFolders: [],
          noteCount: 0,
          folderCount: 0,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    fireEvent.click(await screen.findByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      ["Private/", "Projects/New/", "Work/"],
      ["Projects/"],
      ["note_create", "note_append", "note_set_field", "note_move", "note_edit"],
      false,
    );
  });

  it("opens a legacy grant's scope from the stored allow list, not from nothing", async () => {
    // A legacy grant stored the folders it COULD read, and this build stores the
    // folders it may NOT. Seeding the step empty would read as "leave nothing
    // out", which is a one-click approval of the whole vault; the honest
    // translation is every folder minus what it could read.
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          legacy: true,
          legacyFolders: ["Projects/"],
          excludedFolders: [],
          noteCount: 0,
          folderCount: 0,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    expect(screen.getByTestId("settings.mcp-read-scope").textContent).toContain(
      "older version",
    );
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    // The picker holds exactly what that grant could read, with the rest of the
    // vault excluded from reads by derivation.
    fireEvent.click(screen.getByTestId("settings.mcp-access-picker-open"));
    fireEvent.change(screen.getByTestId("settings.mcp-folder-tree-search"), {
      target: { value: "Project" },
    });
    const selected = screen
      .getAllByTestId("settings.mcp-folder-tree-option")
      .filter((node) => node.getAttribute("data-selected") === "true")
      .map((node) => node.getAttribute("data-value"));
    expect(selected).toEqual(["Projects/"]);
  });

  it("upgrades an old exact whole-vault grant without switching its write tools off", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: [],
          // This old list omitted root and every folder created since approval.
          writeFolders: ["Projects/"],
          writeFollowsRead: false,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    expect(screen.getByTestId("settings.mcp-whole-vault").getAttribute("data-whole-vault")).toBe(
      "true",
    );
    expect(screen.getByTestId("settings.mcp-tool-note_edit").getAttribute("aria-checked")).toBe(
      "true",
    );
    fireEvent.click(screen.getByTestId("settings.mcp-approve"));
    await waitFor(() => expect(setMcpConnectionGrant).toHaveBeenCalledTimes(1));
    expect(setMcpConnectionGrant).toHaveBeenCalledWith(
      "claude-desktop",
      [],
      [],
      [],
      true,
    );
  });

  it("keeps a whole-vault connection with no writable target read-only", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view([
        connection({
          excludedFolders: [],
          writeFolders: [],
          writeFollowsRead: false,
        }),
      ]),
    );
    renderSection();
    await screen.findByTestId("settings.mcp-connection");
    fireEvent.click(screen.getByTestId("settings.mcp-edit"));
    await screen.findByTestId("settings.mcp-step-scope");
    for (const verb of ["note_create", "note_append", "note_set_field", "note_move", "note_edit"]) {
      expect(screen.getByTestId(`settings.mcp-tool-${verb}`).getAttribute("aria-checked")).toBe(
        "false",
      );
    }
    expect(screen.getByTestId("settings.mcp-tool-note_read").getAttribute("aria-checked")).toBe(
      "true",
    );
  });

  it("shows the whole pending queue and allows each request in order", async () => {
    readMcpExternalAccess.mockResolvedValue(
      view(
        [connection()],
        [
          request({ kind: "read", verb: "note_read", folder: "Private/" }),
          request({ folder: "inbox/", summary: "First write" }),
          request({ folder: "Work/", summary: "Second write" }),
        ],
      ),
    );
    renderSection();
    const cards = await screen.findAllByTestId("settings.mcp-request");
    expect(cards).toHaveLength(3);
    expect(cards.map((card) => card.textContent).join("\n")).toContain("First write");
    expect(cards.map((card) => card.textContent).join("\n")).toContain("Second write");
    expect(screen.queryByTestId("settings.mcp-requests-queue")).toBeNull();

    fireEvent.click(screen.getByTestId("settings.mcp-requests-accept-all"));
    await waitFor(() => expect(acceptMcpWriteRequest).toHaveBeenCalledTimes(2));
    expect(acceptMcpReadRequest).toHaveBeenCalledWith("claude-desktop", "Private/");
    expect(acceptMcpWriteRequest).toHaveBeenNthCalledWith(1, "claude-desktop", "inbox/");
    expect(acceptMcpWriteRequest).toHaveBeenNthCalledWith(2, "claude-desktop", "Work/");
    expect(acceptMcpReadRequest.mock.invocationCallOrder[0]).toBeLessThan(
      acceptMcpWriteRequest.mock.invocationCallOrder[0],
    );
    await waitFor(() => expect(readMcpExternalAccess).toHaveBeenCalledTimes(2));
  });

  it("continues allow-all after a partial failure and reloads the remaining queue", async () => {
    const toast = vi.fn();
    acceptMcpWriteRequest
      .mockRejectedValueOnce(new Error("prefs full"))
      .mockResolvedValueOnce(true);
    readMcpExternalAccess.mockResolvedValue(
      view(
        [connection()],
        [
          request({ folder: "inbox/", summary: "Fails" }),
          request({ folder: "Work/", summary: "Still decided" }),
        ],
      ),
    );
    renderSection(toast);
    await screen.findAllByTestId("settings.mcp-request");
    fireEvent.click(screen.getByTestId("settings.mcp-requests-accept-all"));
    await waitFor(() => expect(acceptMcpWriteRequest).toHaveBeenCalledTimes(2));
    expect(acceptMcpWriteRequest).toHaveBeenNthCalledWith(2, "claude-desktop", "Work/");
    await waitFor(() => expect(readMcpExternalAccess).toHaveBeenCalledTimes(2));
    expect(toast).toHaveBeenCalledWith(
      "Some requests could not be allowed. The list has been refreshed.",
    );
  });
});
