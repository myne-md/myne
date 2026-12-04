// @vitest-environment jsdom
//
// A group separator draws the rule, so the row below it must not draw its own.
//
// `ActionRow` puts a 1pt hairline on top of every row, and `ActionRowSeparator`
// puts the heavier group rule between them. A row that forgot `groupTop` therefore
// drew both, one pixel apart — visible as a double border in the templates,
// note-actions and folder-actions sheets (owner, 2026-12-04). The rule is a shape
// of the whole family, so it is asserted once here rather than per sheet.

import i18n from "@myne/i18n";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { ActionRow, ActionRowSeparator } from "../../src/app/flows/editor/sheets/ActionRow";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

describe("ActionRow group separators", () => {
  it("draws one rule between groups, not two", () => {
    const { container } = render(
      <div>
        <ActionRow icon="edit" label="Edit" onClick={() => undefined} testId="row-a" />
        <ActionRowSeparator />
        <ActionRow icon="trash" label="Delete" onClick={() => undefined} testId="row-b" groupTop danger />
      </div>,
    );
    const after = container.querySelector('[data-testid="row-b"]') as HTMLElement;
    // `groupTop` is the whole mechanism: without it the row carries its own
    // border-top on top of the separator's rule. The CSSOM rewrites the `none`
    // shorthand to "medium", so the absence of a drawn line is what is asserted.
    expect(after.style.borderTop).not.toContain("solid");
  });

  it("keeps the hairline between rows inside one group", () => {
    const { container } = render(
      <div>
        <ActionRow icon="edit" label="Edit" onClick={() => undefined} testId="row-c" />
        <ActionRow icon="trash" label="Delete" onClick={() => undefined} testId="row-d" />
      </div>,
    );
    const second = container.querySelector('[data-testid="row-d"]') as HTMLElement;
    expect(second.style.borderTop).toBe("1px solid var(--line-1)");
  });
});
