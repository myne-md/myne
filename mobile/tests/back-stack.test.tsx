// @vitest-environment jsdom
//
// Android Back on the phone (K04).
//
// Two halves, and the second is why this is not a `lib/` unit test: the back
// stack is PURE (`stage.ts`), so it is driven directly, and the Files page's
// in-app back is a rendered control whose only failure mode is being absent,
// which no type checks.
//
// # What Back did before
//
// Nothing in `mobile/src` listened for it, so tauri's Android activity answered
// with `webView.canGoBack() ? goBack() : finish()`. Every screen the stage
// machine put up lived in JS and not in WebView history, so `canGoBack()` was
// false and Back FINISHED THE ACTIVITY from the note editor, the Files page and
// the vault password step. The fix has two parts: a listener at the flow root
// (`AppShell`) that drives the stage machine backwards, and an in-app control on
// the Files page, which had no way back at all.
//
// # The invariants pinned here
//
// - A forward move records the stage it left; a Back press is the inverse.
// - A REVERSE move (`recover.cancel`, `unlock.back-to-picker`) pops the entry for
//   the stage it returns to. Without that the stage the user just came back to
//   sits on the stack, so the next Back press "returns" to the screen already on
//   top and reads as a dead button.
// - A COMMIT records nothing. `create-vault.commit-success` lands on `unlock`,
//   and Back from there must reach the picker (or first-run) the flow was entered
//   from, not the half-filled form the vault was just created from.
// - A back ROOT (`welcome`, `editor` = the notes list) empties the stack, because
//   Back there finishes the activity. This is the one rule that turns into a bug
//   for the whole app if it is inverted: a root that pushed would keep the
//   activity alive forever, and a non-root that cleared would quit mid-flow.
// - The stack is capped, so a picker → unlock → recover → cancel cycle cannot
//   grow it without bound.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACK_STACK_LIMIT,
  isBackRoot,
  popBackStep,
  recordBackStep,
  type Action,
  type BackStack,
  type Stage,
} from "../src/lib/stage";

const picker: Stage = { name: "picker" };
const unlock = (vaultId = "v1"): Stage => ({
  name: "unlock",
  initialStatus: { kind: "Exists" },
  vaultId,
  fromPicker: true,
});
const recover: Stage = { name: "recover", subStep: "phrase-entry" };
const editor: Stage = { name: "editor", vaultId: "v1" };
const welcome: Stage = { name: "welcome" };
const createVault: Stage = { name: "create-vault" };

const step = (stack: BackStack, prev: Stage, next: Stage, action: Action) =>
  recordBackStep(stack, prev, next, action);

describe("the in-app back stack", () => {
  it("records the stage a forward move left, and pops it back", () => {
    const afterSelect = step([], picker, unlock(), { type: "picker.select-vault", vaultId: "v1" });
    expect(afterSelect).toEqual([picker]);
    const afterRecovery = step(afterSelect, unlock(), recover, { type: "unlock.start-recovery" });
    expect(afterRecovery).toEqual([picker, unlock()]);

    const first = popBackStep(afterRecovery);
    expect(first).not.toBeNull();
    expect(first!.stage).toEqual(unlock());
    expect(first!.stack).toEqual([picker]);
    const second = popBackStep(first!.stack);
    expect(second!.stage).toEqual(picker);
    expect(popBackStep(second!.stack)).toBeNull();
  });

  it("records nothing for a commit, so Back does not return to the create form", () => {
    // Entering the flow records where the flow was entered from ...
    const entered = step([], picker, createVault, { type: "picker.create-vault" });
    expect(entered).toEqual([picker]);
    // ... and the vault being created is not an undoable step.
    const landed = step(entered, createVault, unlock("new"), {
      type: "create-vault.commit-success",
      vaultId: "new",
    });
    expect(landed).toEqual([picker]);
    expect(popBackStep(landed)!.stage).toEqual(picker);
  });

  it("pops the step a reverse move undoes, so the next Back is not a dead press", () => {
    // picker → unlock → recover: two forward moves, two recorded steps.
    const atUnlock = step([], picker, unlock("v1"), { type: "picker.select-vault", vaultId: "v1" });
    expect(atUnlock).toEqual([picker]); // a forward move pushes exactly once
    const atRecover = step(atUnlock, unlock("v1"), recover, { type: "unlock.start-recovery" });
    expect(atRecover).toEqual([picker, unlock("v1")]);

    // Cancel is `unlock.start-recovery`'s inverse, so it consumes the step that
    // move recorded. Hand-written rather than derived, in the shape
    // `transition(recover, recover.cancel)` returns: the recorded entry carries
    // `fromPicker: true` and this one does not, so the two are NOT structurally
    // equal — the pop is gated on the stage NAME, as the re-entry guard is.
    const cancelledUnlock: Stage = { name: "unlock", initialStatus: { kind: "Exists" }, vaultId: "v1" };
    const afterCancel = step(atRecover, recover, cancelledUnlock, {
      type: "recover.cancel",
      vaultId: "v1",
    });
    // The defect: this used to stay `[picker, unlock("v1")]`, leaving the stage
    // recover.cancel returned to on the stack.
    expect(afterCancel).toEqual([picker]);

    // Back after recover.cancel reaches the stage BEFORE it, not the same one.
    const back = popBackStep(afterCancel);
    expect(back).not.toBeNull();
    expect(back!.stage).toEqual(picker);
    expect(back!.stage.name).not.toBe("unlock");
    expect(back!.stack).toEqual([]);
  });

  it("pops the picker a back-to-picker chevron returned to", () => {
    const atUnlock = step([], picker, unlock("v1"), { type: "picker.select-vault", vaultId: "v1" });
    // `unlock.back-to-picker` inverts `picker.select-vault`, so Back at the picker
    // must finish the activity rather than pop the picker onto itself.
    const backAtPicker = step(atUnlock, unlock("v1"), picker, { type: "unlock.back-to-picker" });
    expect(backAtPicker).toEqual([]);
    expect(popBackStep(backAtPicker)).toBeNull();
  });

  it("pops nothing when a reverse move lands on a stage no entry names", () => {
    // Boot routed straight into `recover` (a `Recovering` slot), so nothing ever
    // recorded the unlock the cancel returns to. A reverse move must neither
    // invent nor consume an entry in that case.
    expect(step([], recover, unlock("v1"), { type: "recover.cancel", vaultId: "v1" })).toEqual([]);
    expect(step([picker], recover, unlock("v1"), { type: "recover.cancel", vaultId: "v1" })).toEqual([
      picker,
    ]);
  });

  it("leaves the stack alone for a verdict the shell dispatches, so the wait cannot re-arm itself", () => {
    // `editor.awaiting-approval` is dispatched ONCE after unlock and is not a
    // screen the user chose. Recording the editor under it would let a Back press
    // return to the editor, where the verdict effect dispatches it again: an
    // endless pair of screens.
    const onEnter = step([], editor, { name: "pending-approval", vaultId: "v1" }, {
      type: "editor.awaiting-approval",
    });
    expect(onEnter).toEqual([]);
  });

  it("empties the stack on a back root, because Back there finishes the activity", () => {
    expect(isBackRoot(welcome)).toBe(true);
    expect(isBackRoot(editor)).toBe(true);
    for (const stage of [picker, unlock(), recover, createVault, { name: "restore-backup", entry: "welcome" } as Stage]) {
      expect(isBackRoot(stage)).toBe(false);
    }
    const stack: BackStack = [picker, unlock()];
    expect(step(stack, unlock(), editor, { type: "unlock.success" })).toEqual([]);
    // Re-probe routing (post-delete, restore exit) lands on a root the same way.
    expect(step(stack, { name: "restore-backup", entry: "picker" }, welcome, {
      type: "welcome.restore-backup",
    })).toEqual([]);
  });

  it("does not record a re-entry of the same stage", () => {
    // A move that keeps the stage NAME and changes only its payload is the same
    // screen re-addressed (`editor.join-success` is the live one, and it is also a
    // back root, so it is covered above). Pinned on the reducer's guard rather
    // than on that arm, so the guard cannot be deleted without a failure.
    const stack: BackStack = [picker];
    expect(step(stack, unlock("v1"), unlock("v2"), { type: "picker.select-vault", vaultId: "v2" })).toBe(
      stack,
    );
  });

  it("caps the stack instead of growing it", () => {
    let stack: BackStack = [];
    for (let i = 0; i < BACK_STACK_LIMIT + 4; i += 1) {
      stack = step(stack, unlock(`v${i}`), recover, { type: "unlock.start-recovery" });
    }
    expect(stack).toHaveLength(BACK_STACK_LIMIT);
    // The OLDEST entries are the ones dropped, and the NEAREST screen is still one
    // press away — the direction Back is used in.
    expect(stack[0]).toEqual(unlock("v4")); // v0..v3 were dropped
    expect(popBackStep(stack)!.stage).toEqual(unlock(`v${BACK_STACK_LIMIT + 3}`));
  });
});

// ── The Files page's in-app back ─────────────────────────────────────────────
// The page variant rendered no back control at all (the `sheet` variant's close
// button is the `Sheet`'s own), so the Files tab was a dead end except for Back —
// which finished the activity. `TemplatesSheet` had already solved the same page
// variant with a chevron above the title; this is the same shape.

const catalogList = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", async (importOriginal) => {
  const real = await importOriginal<typeof import("react-i18next")>();
  return { ...real, useTranslation: () => ({ t: (key: string) => key }) };
});
vi.mock("../src/lib/attachments", () => ({
  catalogList,
  attachmentSetFolders: vi.fn(),
  attachmentDelete: vi.fn(),
  attachmentRename: vi.fn(),
  attachmentUnusedList: vi.fn(),
  attachmentCleanUnused: vi.fn(),
  importFile: vi.fn(),
  ATTACHMENT_ACCEPT: "image/*",
}));
vi.mock("../src/lib/attachmentRef", () => ({ attachmentSrc: (id: string) => `attachment://localhost/${id}` }));
vi.mock("../src/lib/app-window", () => ({ HAS_TAURI: true }));
vi.mock("../src/lib/use-prefs", () => ({ usePrefs: () => ({ prefs: {} }) }));

import { AttachmentsSheet } from "../src/app/flows/AttachmentsSheet";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("the Files page's in-app back", () => {
  it("offers a back control that is the page's own close exit", async () => {
    catalogList.mockResolvedValue([]);
    const onClose = vi.fn();
    render(<AttachmentsSheet variant="page" onClose={onClose} />);
    const back = await screen.findByTestId("files.page.back");
    // The label is the shared "Notes" string `TemplatesSheet`'s page back uses,
    // so the two page variants cannot drift into two names for one destination.
    expect(back.textContent).toContain("commandPalette.sectionNotes");
    fireEvent.click(back);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not repeat it on the sheet variant, which has the Sheet's own close", async () => {
    catalogList.mockResolvedValue([]);
    render(<AttachmentsSheet onClose={() => {}} />);
    await waitFor(() => expect(screen.queryByTestId("files.page")).toBeNull());
    expect(screen.queryByTestId("files.page.back")).toBeNull();
  });
});
