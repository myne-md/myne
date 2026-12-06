// @vitest-environment jsdom
//
// The AI transcript on the phone renders markdown (owner report, 2026-12-07).
//
// Every model answer is written in markdown, and an assistant turn was one
// `pre-wrap` paragraph: `**Health Routines**` arrived with its asterisks and
// `` `Areas/Health` `` with its backticks, on the one surface whose honesty note
// asks the reader to read the answer carefully. Desktop had solved this with
// `ChatMarkdown` (myne-md/myne#771); the phone had no renderer at all.
//
// What is pinned here is the renderer the transcript now uses - the reading
// mode's own blocks - plus the one rule it adds back: a note the model names in
// its prose stays pressable, including inside bold text, because that press is
// what the plain-text turn used to own.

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

import { MarkdownBlocks } from "../src/components/MarkdownView";
import { renderMentionSegments } from "../src/components/MentionText";
import { linkifyMentions } from "@myne/note-mentions";

function render(node: ReturnType<typeof createElement>): HTMLElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(node));
  return container;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("MarkdownBlocks", () => {
  it("renders the rich half of a model's answer instead of its source", () => {
    const el = render(
      createElement(MarkdownBlocks, {
        text: [
          "## Weight Log",
          "",
          "Done — **both changes** are in, see `Areas/Health`.",
          "",
          "- fish oil",
          "- creatine",
        ].join("\n"),
        onOpenWikilink: () => {},
        fontSize: 14,
      }),
    );
    const text = el.textContent ?? "";
    // No markup survives into the text...
    expect(text).not.toContain("**");
    expect(text).not.toContain("`");
    expect(text).not.toContain("##");
    // ...and the meaning is carried by real elements.
    expect(el.querySelector("strong")?.textContent).toBe("both changes");
    expect(el.querySelector("code")?.textContent).toBe("Areas/Health");
    expect(el.querySelectorAll("li")).toHaveLength(2);
  });

  it("keeps a code block verbatim, where a note name is a sample and not a link", () => {
    const el = render(
      createElement(MarkdownBlocks, {
        text: "```\nAreas/Health\n```",
        onOpenWikilink: () => {},
        linkify: (t: string) =>
          createElement("a", { "data-mentioned": t }, t),
      }),
    );
    expect(el.querySelector("pre")?.textContent).toContain("Areas/Health");
    expect(el.querySelector("[data-mentioned]")).toBeNull();
  });

  it("is empty for empty text, so a turn's own furniture is not padded", () => {
    const el = render(
      createElement(MarkdownBlocks, { text: "   ", onOpenWikilink: () => {} }),
    );
    expect((el.textContent ?? "").trim()).toBe("");
  });

  it("routes a wikilink through the caller's opener", () => {
    const opened: string[] = [];
    const el = render(
      createElement(MarkdownBlocks, {
        text: "see [[Weight Log]]",
        onOpenWikilink: (target: string) => opened.push(target),
      }),
    );
    const link = el.querySelector('[role="link"]') as HTMLElement;
    expect(link.textContent).toBe("Weight Log");
    link.click();
    expect(opened).toEqual(["Weight Log"]);
  });
});

describe("renderMentionSegments", () => {
  it("keeps a note mention pressable inside the markdown text", () => {
    const opened: string[] = [];
    const el = render(
      createElement(MarkdownBlocks, {
        text: "Done - both changes are in, and Areas/Health covers it.",
        onOpenWikilink: () => {},
        // The real matcher, so this asserts the wiring the transcript uses rather
        // than a hand-built segment list that could pass on its own.
        linkify: (text: string) =>
          renderMentionSegments(
            linkifyMentions(text, [{ text: "Areas/Health", noteUuid: "note-9" }]),
            (id) => opened.push(id),
          ),
      }),
    );
    const mention = el.querySelector('[data-testid="ai.mention-link"]') as HTMLElement;
    expect(mention.textContent).toBe("Areas/Health");
    mention.click();
    expect(opened).toEqual(["note-9"]);
  });
});
