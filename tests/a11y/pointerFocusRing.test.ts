// @vitest-environment jsdom
//
// Regression guard for myne-md/myne#51: a pointer press on an already
// keyboard-focused control clears so the app's global `:focus-visible` ring
// does not stick under pointer modality. Text-entry controls keep focus/caret.

import { afterEach, describe, expect, it, vi } from "vitest";
import { installPointerFocusRelease } from "../../src/lib/pointer-focus";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  document.body.innerHTML = "";
});

function install(): void {
  cleanups.push(installPointerFocusRelease(document));
}

function markFocusVisible(el: HTMLElement): void {
  vi.spyOn(el, "matches").mockImplementation(
    (selector: string) => selector === ":focus-visible",
  );
}

function press(target: EventTarget): Event {
  const event = new Event("pointerdown", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

describe("installPointerFocusRelease", () => {
  it("blurs a focus-visible button on a pointer press and does not prevent default", () => {
    install();
    const button = document.createElement("button");
    document.body.append(button);
    markFocusVisible(button);
    button.focus();
    expect(document.activeElement).toBe(button);

    const event = press(button);
    expect(document.activeElement).not.toBe(button);
    expect(event.defaultPrevented).toBe(false);
  });

  it("blurs a focus-visible tree row when the press lands on its child", () => {
    install();
    const row = document.createElement("div");
    row.setAttribute("role", "treeitem");
    row.tabIndex = 0;
    const label = document.createElement("span");
    row.append(label);
    document.body.append(row);
    markFocusVisible(row);
    row.focus();

    const event = press(label);
    expect(document.activeElement).not.toBe(row);
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not blur when the press lands on another element or the body", () => {
    install();
    const button = document.createElement("button");
    const other = document.createElement("button");
    document.body.append(button, other);
    markFocusVisible(button);
    button.focus();

    press(other);
    expect(document.activeElement).toBe(button);
    press(document.body);
    expect(document.activeElement).toBe(button);
  });

  it("keeps text inputs of every text-entry type focused across a pointerdown", () => {
    install();
    for (const type of [
      null,
      "text",
      "search",
      "email",
      "password",
      "url",
      "tel",
      "number",
      "date",
      "datetime-local",
      "month",
      "time",
      "week",
    ]) {
      const input = document.createElement("input");
      if (type !== null) input.type = type;
      document.body.append(input);
      markFocusVisible(input);
      input.focus();
      expect(document.activeElement, String(type)).toBe(input);
      press(input);
      expect(document.activeElement, String(type)).toBe(input);
      input.remove();
    }
  });

  it("keeps a textarea focused and preserves its selection", () => {
    install();
    const textarea = document.createElement("textarea");
    textarea.value = "hello world";
    document.body.append(textarea);
    markFocusVisible(textarea);
    textarea.focus();
    textarea.setSelectionRange(2, 4);

    press(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(2);
    expect(textarea.selectionEnd).toBe(4);
  });

  it("keeps a contenteditable element focused across a pointerdown", () => {
    install();
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.tabIndex = 0;
    const child = document.createElement("span");
    child.textContent = "editable";
    editable.append(child);
    document.body.append(editable);
    markFocusVisible(editable);
    editable.focus();

    press(child);
    expect(document.activeElement).toBe(editable);
  });

  it("blurs non-text inputs such as checkboxes", () => {
    install();
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    document.body.append(checkbox);
    markFocusVisible(checkbox);
    checkbox.focus();

    press(checkbox);
    expect(document.activeElement).not.toBe(checkbox);
  });

  it("leaves an element focused when focus arrives without a pointerdown", () => {
    install();
    const button = document.createElement("button");
    document.body.append(button);
    markFocusVisible(button);

    button.focus();
    expect(document.activeElement).toBe(button);
  });
});
