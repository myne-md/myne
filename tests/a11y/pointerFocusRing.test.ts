// @vitest-environment jsdom
//
// Regression guard for myne-md/myne#51: a pointer press on an already
// keyboard-focused control must not leave the global `:focus-visible` ring
// stuck under pointer modality. The installer sets a root attribute that CSS
// reads, leaving focus, click targets and text-entry carets untouched.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { installPointerFocusRelease } from "../../src/lib/pointer-focus";

const tokensCss = readFileSync("src/styles/tokens.css", "utf8");

const TEXT_ENTRY_TYPES = [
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
] as const;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  delete document.documentElement.dataset.inputModality;
  document.body.innerHTML = "";
});

function install(): () => void {
  const cleanup = installPointerFocusRelease(document);
  cleanups.push(cleanup);
  return cleanup;
}

function pointerDown(target: EventTarget): Event {
  const event = new Event("pointerdown", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function keyDown(target: EventTarget): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Tab",
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("installPointerFocusRelease", () => {
  it("marks pointer modality on pointerdown without blurring or cancelling the event", () => {
    install();
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();

    let bubbled = false;
    const onBubble = (): void => {
      bubbled = true;
    };
    document.addEventListener("pointerdown", onBubble);
    const event = pointerDown(button);
    document.removeEventListener("pointerdown", onBubble);

    expect(document.documentElement.dataset.inputModality).toBe("pointer");
    expect(document.activeElement).toBe(button);
    expect(event.defaultPrevented).toBe(false);
    expect(bubbled).toBe(true);
  });

  it("clears pointer modality on keydown", () => {
    install();
    pointerDown(document.body);
    expect(document.documentElement.dataset.inputModality).toBe("pointer");

    keyDown(document.body);
    expect(document.documentElement.dataset.inputModality).toBeUndefined();
  });

  it("keeps the attribute across repeated pointerdowns and cleanup removes both listeners", () => {
    const cleanup = install();
    pointerDown(document.body);
    pointerDown(document.body);
    expect(document.documentElement.dataset.inputModality).toBe("pointer");

    cleanup();
    expect(document.documentElement.dataset.inputModality).toBeUndefined();

    pointerDown(document.body);
    expect(document.documentElement.dataset.inputModality).toBeUndefined();

    document.documentElement.dataset.inputModality = "pointer";
    keyDown(document.body);
    expect(document.documentElement.dataset.inputModality).toBe("pointer");
  });

  it("toggles the attribute for every kind of active element without moving focus", () => {
    install();
    const controls: Array<[string, () => HTMLElement]> = [
      ["default input", () => document.createElement("input")],
      ...TEXT_ENTRY_TYPES.map(
        (type): [string, () => HTMLElement] => [
          `input type=${type}`,
          () => {
            const input = document.createElement("input");
            input.type = type;
            return input;
          },
        ],
      ),
      [
        "empty-type input",
        () => {
          const input = document.createElement("input");
          input.setAttribute("type", "");
          return input;
        },
      ],
      ["textarea", () => document.createElement("textarea")],
      [
        "contenteditable",
        () => {
          const editable = document.createElement("div");
          editable.setAttribute("contenteditable", "true");
          editable.tabIndex = 0;
          return editable;
        },
      ],
      [
        "checkbox",
        () => {
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          return checkbox;
        },
      ],
      ["button", () => document.createElement("button")],
      [
        "link",
        () => {
          const link = document.createElement("a");
          link.href = "#";
          return link;
        },
      ],
      ["select", () => document.createElement("select")],
      [
        "tree row",
        () => {
          const row = document.createElement("div");
          row.setAttribute("role", "treeitem");
          row.tabIndex = 0;
          return row;
        },
      ],
      [
        "tab",
        () => {
          const tab = document.createElement("div");
          tab.setAttribute("role", "tab");
          tab.tabIndex = 0;
          return tab;
        },
      ],
    ];

    for (const [label, make] of controls) {
      const control = make();
      document.body.append(control);
      control.focus();
      expect(document.activeElement, label).toBe(control);

      pointerDown(control);
      expect(document.documentElement.dataset.inputModality, label).toBe("pointer");
      expect(document.activeElement, label).toBe(control);

      keyDown(control);
      expect(document.documentElement.dataset.inputModality, label).toBeUndefined();
      expect(document.activeElement, label).toBe(control);
      control.remove();
    }
  });
});

describe("pointer-modality CSS", () => {
  it("suppresses the ring for non-text controls while naming every text-entry exception", () => {
    const start = tokensCss.indexOf(':root[data-input-modality="pointer"]');
    expect(start, "pointer-modality suppression block is missing").toBeGreaterThanOrEqual(0);
    const end = tokensCss.indexOf("@media (forced-colors: active)", start);
    const block = tokensCss.slice(start, end === -1 ? undefined : end);

    expect(block).toContain("outline: none !important");
    expect(block).toContain("box-shadow: none !important");
    for (const suppressed of [
      "button:focus-visible",
      '[role="button"]:focus-visible',
      "select:focus-visible",
      "a:focus-visible",
      '[role="treeitem"]:focus-visible',
      '[role="tab"]:focus-visible',
      ".myne-checkbox:focus-visible .myne-checkbox__box",
    ]) {
      expect(block, `missing suppressed selector: ${suppressed}`).toContain(suppressed);
    }

    expect(block).toContain("input[type]:not(");
    expect(block).toContain("textarea");
    expect(block).toContain("[contenteditable]");
    expect(block).toContain('[type=""]');
    for (const type of TEXT_ENTRY_TYPES) {
      expect(block, `missing text-entry exception for ${type}`).toContain(
        `[type="${type}"]`,
      );
    }
  });
});
