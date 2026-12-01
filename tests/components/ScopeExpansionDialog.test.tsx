// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
//
// The three shapes a widening can carry (myne#82). A folder is the shipped one;
// a template and the wide spelling are new, and the copy for them is what this
// file pins. The grant each shape widens onto is built by
// `grantForScopeRequest`, so the sentences here and the number the host is asked
// for cannot describe different things.
//
// Rendered against the REAL English catalog rather than a mocked `t`, so a key
// that is missing from `locales/en` fails here instead of shipping as its own
// name.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ScopeExpansionDialog } from "../../src/notes/agent/components/ScopeExpansionDialog";

const TEMPLATE_ID = "0198c0de-0000-7000-8000-000000000000";

// This suite runs without `globals`, so the automagic cleanup other component
// tests inherit does not run here.
afterEach(cleanup);

function dialog(
  request: Parameters<typeof ScopeExpansionDialog>[0]["request"],
  overrides: Partial<Parameters<typeof ScopeExpansionDialog>[0]> = {},
) {
  render(
    <ScopeExpansionDialog
      request={request}
      noteCount={12}
      excludedCount={2}
      newTotal={16}
      reason="I need the wording to stay consistent."
      arm="local"
      onApprove={vi.fn()}
      onDecline={vi.fn()}
      {...overrides}
    />,
  );
}

describe("ScopeExpansionDialog", () => {
  it("names the folder for a folder request", () => {
    dialog({ kind: "folder", folder: "Projects" });
    expect(screen.getByTestId("agentScope.title").textContent).toBe(
      "Include Projects?",
    );
    expect(screen.getByTestId("agentScope.grant").textContent).toContain(
      "12 notes",
    );
    expect(screen.getByTestId("agentScope.grant").textContent).toContain(
      "Projects",
    );
  });

  it("names the template, not its id, for a template request", () => {
    dialog({ kind: "template", id: TEMPLATE_ID, title: "Weekly" });
    expect(screen.getByTestId("agentScope.title").textContent).toBe(
      "Include the template Weekly?",
    );
    expect(screen.getByTestId("agentScope.grant").textContent).toBe(
      "The AI would be able to read and change Weekly.",
    );
  });

  it("falls back to the id only when the template has no title", () => {
    dialog({ kind: "template", id: TEMPLATE_ID, title: null });
    expect(screen.getByTestId("agentScope.title").textContent).toContain(
      TEMPLATE_ID,
    );
  });

  it("counts templates in the plural for the wide request", () => {
    dialog({ kind: "allTemplates" }, { noteCount: 3 });
    expect(screen.getByTestId("agentScope.title").textContent).toBe(
      "Include every template?",
    );
    expect(screen.getByTestId("agentScope.grant").textContent).toBe(
      "The AI would be able to read and change 3 templates.",
    );
  });

  it("says the counts could not be checked without naming a folder", () => {
    dialog({ kind: "allTemplates" }, { noteCount: null });
    expect(screen.getByTestId("agentScope.countsUnavailable").textContent).toBe(
      "The AI asked to also read templates. How many that adds could not be checked just now.",
    );
  });
});
