// @vitest-environment jsdom
//
// K10/K11 on the Properties widget.
//
// K10: the app stamps `updated:` as an ISO-8601 UTC instant, and the managed row
// printed those bytes verbatim beside a raw `updated` key. The key stays raw (no
// per-field label exists in the catalog), but the value now goes through the
// shared instant formatter, so it reads as a date in the user's own format and
// zone. Every other managed value stays byte-verbatim, because that row is the
// only representation of the line in the interface.
//
// K11: a block widget with many properties used to cost its full height and
// push the note body down. The list is now a bounded, internally scrolling
// region once it crosses the row cap, and only then becomes a tab stop.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { frontmatterDecorations } from "../../src/editor/decorations/frontmatter";
import i18n from "../../src/i18n";
import {
  __resetDateTimeDisplayForTest,
  setDateTimeDisplay,
} from "@myne/editor/host/lib/datetimeFormat";

type Mounted = { view: EditorView; host: HTMLElement };

function mount(lines: readonly string[]): Mounted {
  const doc = ["---", ...lines, "---", "", "body", ""].join("\n");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length, head: doc.length },
      extensions: [frontmatterDecorations()],
    }),
    parent: host,
  });
  view.requestMeasure();
  return { view, host };
}

let mounted: Mounted | null = null;

beforeEach(() => {
  setDateTimeDisplay({
    dateFormat: "iso",
    timeFormat: "24h",
    timeZone: "UTC",
    locale: "en",
  });
});

afterEach(() => {
  if (mounted !== null) {
    mounted.view.destroy();
    mounted.host.remove();
  }
  mounted = null;
  __resetDateTimeDisplayForTest();
});

function managedRow(key: string): HTMLElement | null {
  return mounted!.host.querySelector<HTMLElement>(
    `[data-managed="true"][data-managed-key="${key}"]`,
  );
}

describe("K10: the `updated` value is human, the key is not re-invented", () => {
  it("renders the stamped ISO instant as the shared formatter's date", () => {
    mounted = mount(["updated: 2026-08-05T10:00:00Z"]);
    const row = managedRow("updated");
    expect(row).not.toBeNull();
    expect(
      row!.querySelector(".cm-fm-properties-value-static")?.textContent,
    ).toBe("2026-08-05");
    // The raw stamp is gone from what the reader sees or hears.
    expect(mounted.host.textContent).not.toContain("2026-08-05T10:00:00Z");
    expect(row!.getAttribute("aria-label")).toContain("2026-08-05");
  });

  it("routes the key through the managed-label path, and falls back to the key", () => {
    const keyCell = () =>
      managedRow("updated")?.querySelector(".cm-fm-properties-key-static")
        ?.textContent;
    // The catalog carries `editor.frontmatter.managedLabel.updated` ("Updated"),
    // so the cell must read it: proof the code addresses that key rather than
    // re-deriving a label of its own.
    mounted = mount(["updated: 2026-08-05T10:00:00Z"]);
    expect(keyCell()).toBe("Updated");
    expect(managedRow("updated")?.getAttribute("aria-label")).toContain(
      "Updated:",
    );
    mounted.view.destroy();
    mounted.host.remove();
    // And with the entry absent, a locale that has not translated it yet falls
    // back to the key instead of rendering nothing: the state 31 catalogs are in
    // until the localisation owner fills them. The bundle is captured and put
    // back, because the runtime's resources are module-global and blanking them
    // would leave every later test in this file rendering raw keys.
    const saved = i18n.getResourceBundle("en", "common");
    try {
      i18n.removeResourceBundle("en", "common");
      i18n.addResourceBundle("en", "common", {}, true, true);
      mounted = mount(["updated: 2026-08-05T10:00:00Z"]);
      expect(keyCell()).toBe("updated");
    } finally {
      i18n.removeResourceBundle("en", "common");
      i18n.addResourceBundle("en", "common", saved, true, true);
    }
  });

  it("decodes a quoted stamp through the field's own reader before formatting", () => {
    mounted = mount(['updated: "2026-08-05T10:00:00Z"']);
    expect(
      managedRow("updated")?.querySelector(".cm-fm-properties-value-static")
        ?.textContent,
    ).toBe("2026-08-05");
  });

  it("keeps every other managed value byte-verbatim", () => {
    // The exception is `updated:` alone. A `trashed:` stamp is the only record
    // of that line in the UI, so it may not be display-normalised.
    mounted = mount(['trashed: "2026-08-01T10:00:00Z"']);
    expect(
      managedRow("trashed")?.querySelector(".cm-fm-properties-value-static")
        ?.textContent,
    ).toBe('"2026-08-01T10:00:00Z"');
  });
});

describe("K11: a tall Properties block is bounded and scrolls", () => {
  const many = Array.from({ length: 15 }, (_, i) => `property${i}: value${i}`);

  it("caps the list and makes it a labelled, keyboard-reachable region", () => {
    mounted = mount(many);
    const list = mounted.host.querySelector<HTMLElement>(
      ".cm-fm-properties-list",
    );
    expect(list).not.toBeNull();
    expect(list!.style.maxHeight).toBe("18em"); // 10 rows × 1.8em
    expect(list!.style.overflowY).toBe("auto");
    expect(list!.tabIndex).toBe(0);
    expect(list!.getAttribute("role")).toBe("region");
    expect(list!.getAttribute("aria-label")).toBe("Properties");
    // All rows stay in the DOM: the cap is a scroll, not a deletion. Plus the
    // always-present `tags` row, which no property line in this fixture draws.
    expect(
      list!.querySelectorAll(".cm-fm-properties-row"),
    ).toHaveLength(many.length + 1);
  });

  it("does not turn a short note's list into a focus target", () => {
    mounted = mount(["status: draft", "priority: high"]);
    const list = mounted.host.querySelector<HTMLElement>(
      ".cm-fm-properties-list",
    );
    expect(list!.style.maxHeight).toBe("");
    expect(list!.tabIndex).toBe(-1); // the DOM default, never set by the widget
  });
});
