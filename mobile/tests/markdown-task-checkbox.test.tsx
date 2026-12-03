// @vitest-environment jsdom
//
// K33: reading mode drew a task item as the literal text `[ ] …`.
//
// The shared block parser strips the bullet but keeps the GFM marker, and this
// renderer painted it as text with no checkbox. Reading mode is read-only, so
// the marker becomes a disabled native checkbox and the marker itself is
// removed. The live-preview decorations are deliberately untouched (myne#563).

import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";

vi.mock("@myne/editor/attachments/lightbox", () => ({
  showAttachmentLightbox: vi.fn(),
}));
vi.mock("../src/lib/attachmentRef", () => ({
  attachmentSrc: (id: string) => `mock-attachment://${id}`,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { MarkdownView } from "../src/components/MarkdownView";

function renderText(text: string): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => {
    root.render(
      createElement(MarkdownView, {
        text,
        onOpenWikilink: () => {},
        fontFamily: "var(--font-sans)",
        fontSize: 15,
      }),
    );
  });
  return container;
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("MarkdownView renders task list items (K33)", () => {
  it("draws a disabled checkbox for [ ] and [x] and removes the marker", () => {
    const container = renderText("- [ ] open\n- [x] done");
    const boxes = Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    );
    expect(boxes).toHaveLength(2);
    expect(boxes.map((b) => b.checked)).toEqual([false, true]);
    expect(boxes.every((b) => b.disabled)).toBe(true);
    expect(container.textContent).not.toContain("[ ]");
    expect(container.textContent).not.toContain("[x]");
    expect(container.textContent).toContain("open");
    expect(container.textContent).toContain("done");
  });

  it("leaves an ordinary list item as plain text", () => {
    const container = renderText("- just a note");
    expect(
      container.querySelectorAll('input[type="checkbox"]'),
    ).toHaveLength(0);
    expect(container.textContent).toContain("just a note");
  });

  it("keeps the item's inline formatting after the marker", () => {
    const container = renderText("- [ ] **bold** text");
    const box = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(box).not.toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("bold");
  });
});
