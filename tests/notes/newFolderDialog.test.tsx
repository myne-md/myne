// @vitest-environment jsdom
//
// The sidebar's new-folder DIALOG (owner, 2026-12-08: "this folder creation on
// desktop shouldn't be inline but rather a proper modal").
//
// Three things the inline input could not promise, and each is a case here. The
// caret starts in the field rather than on the dialog's close button, because a
// naming dialog that opens with nowhere to type loses the first keystroke. An
// empty name cancels instead of creating a folder called "". And the parent it
// will land in is stated on the surface, since a dialog has no row to hang from.

import { describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { NewFolderDialog } from "../../src/notes/components/NewFolderDialog";

async function render(node: React.ReactNode): Promise<{ host: HTMLElement; cleanup: () => void }> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return {
    host,
    cleanup: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

function field(host: HTMLElement): HTMLInputElement {
  const input = host.querySelector<HTMLInputElement>('[data-testid="notes.new-folder-input"]');
  if (input === null) throw new Error("the dialog has no name field");
  return input;
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(target: Element | null, key?: string): Promise<void> {
  await act(async () => {
    if (key !== undefined) {
      target?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      return;
    }
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("the new-folder dialog", () => {
  it("starts with the caret in the field, so the first keystroke lands", async () => {
    const { host, cleanup } = await render(
      <NewFolderDialog parentPath="" onCommit={() => undefined} onCancel={() => undefined} />,
    );
    expect(document.activeElement).toBe(field(host));
    cleanup();
  });

  it("names the parent it will land in", async () => {
    const { host, cleanup } = await render(
      <NewFolderDialog parentPath="Projects" onCommit={() => undefined} onCancel={() => undefined} />,
    );
    expect(field(host).placeholder).toContain("Projects");
    cleanup();
  });

  it("commits on Enter, trimmed", async () => {
    const committed: string[] = [];
    const { host, cleanup } = await render(
      <NewFolderDialog
        parentPath=""
        onCommit={(name) => committed.push(name)}
        onCancel={() => committed.push("<cancel>")}
      />,
    );
    await type(field(host), "  Arsiv  ");
    await press(field(host), "Enter");
    expect(committed).toEqual(["Arsiv"]);
    cleanup();
  });

  it("cancels rather than creating a folder with no name", async () => {
    const calls: string[] = [];
    const { host, cleanup } = await render(
      <NewFolderDialog
        parentPath=""
        onCommit={(name) => calls.push(`commit:${name}`)}
        onCancel={() => calls.push("cancel")}
      />,
    );
    await type(field(host), "   ");
    await press(field(host), "Enter");
    expect(calls).toEqual(["cancel"]);
    cleanup();
  });

  it("commits from the primary control, the way a dialog's action does", async () => {
    const committed: string[] = [];
    const { host, cleanup } = await render(
      <NewFolderDialog
        parentPath=""
        onCommit={(name) => committed.push(name)}
        onCancel={() => undefined}
      />,
    );
    await type(field(host), "Work");
    await press(host.querySelector('[data-testid="notes.new-folder-create"]'));
    expect(committed).toEqual(["Work"]);
    cleanup();
  });

  it("leaves without creating anything when Cancel is pressed", async () => {
    const calls: string[] = [];
    const { host, cleanup } = await render(
      <NewFolderDialog
        parentPath=""
        onCommit={(name) => calls.push(`commit:${name}`)}
        onCancel={() => calls.push("cancel")}
      />,
    );
    await type(field(host), "Work");
    const cancel = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel",
    );
    await press(cancel ?? null);
    expect(calls).toEqual(["cancel"]);
    cleanup();
  });
});
