// The roster meta-guard's own spec (audit section 4: "72 lines say CI gate, 26 of
// them run in neither lane").
//
// Root `AGENTS.md`: "Verifying a guard means breaking it, not running it. Inject
// the exact defect the guard now claims to catch, watch it name that defect, then
// restore." Every case below is an injection against an injected roster AND an
// injected corpus, which is why `audit` is pure over `{ rows, corpus }`: a test
// that pointed this at the real roster could only assert whatever the repository
// happens to say today, and would go green again the moment somebody deleted the
// row it was about.
//
// The six shapes are the six shapes the real roster contains: a lie, a direct
// gate, an indirect one through a pnpm script, a test spec, a library, and a row
// that makes no CI claim at all.

import { describe, expect, it } from "vitest";

import {
  audit,
  claimsCi,
  mentions,
  parseRoster,
  rowKind,
} from "../../scripts/check-guard-roster.mjs";

/** A roster row in the table's own shape: name cell, description, `Fires in`. */
function row(name: string, fires: string, description = "what it enforces"): string {
  return `| \`${name}\` | ${description} | ${fires} |`;
}

function corpus(overrides: Record<string, unknown> = {}) {
  return {
    ciGuardsText: "run node scripts/check-real-ci.mjs\n",
    workflowText: "      - run: node scripts/check-in-workflow.mjs\n",
    workflowCount: 2,
    indirectText: "node scripts/check-via-build.mjs\n",
    invokedScripts: ["build", "test"],
    runsVitest: true,
    importers: () => ["scripts/check-real-ci.mjs"],
    ...overrides,
  };
}

const parse = (rows: string[]) => parseRoster(["| Guard | Enforces | Fires in |", "|---|---|---|", ...rows].join("\n"));

describe("parseRoster", () => {
  it("reads the guard names out of the first cell, composites included", () => {
    const rows = parse([row("check-web-screens.mjs` / `check-web-surfaces.mjs", "CI `web-build`")]);
    expect(rows[0].files).toEqual(["check-web-screens.mjs", "check-web-surfaces.mjs"]);
  });

  it("keeps the LAST cell as the `Fires in` claim, even when a description contains pipes", () => {
    const rows = parse([row("check-x.mjs", "`pre-commit` + CI `pnpm-build`")]);
    expect(rows[0].fires).toBe("`pre-commit` + CI `pnpm-build`");
  });

  it("takes a library row's description off the file name", () => {
    const rows = parse([
      "| `scripts/lib/ci-workflows.mjs` (the roster behind three guards) | x | `pre-commit` |",
    ]);
    expect(rows[0].files).toEqual(["scripts/lib/ci-workflows.mjs"]);
  });
});

describe("claimsCi", () => {
  it("claims CI for an explicit step, an indirect build, and a workflow path", () => {
    expect(claimsCi("`pre-commit` + CI `pnpm-build`")).toBe(true);
    expect(claimsCi("`pnpm stories:test` (CI `vitest`)")).toBe(true);
    expect(claimsCi("`.github/workflows/e2e-nightly.yml` `Stable floor`")).toBe(true);
  });

  it("does not claim CI for pre-commit only, by hand, private tree or companion", () => {
    expect(claimsCi("`pre-commit`")).toBe(false);
    expect(claimsCi("**by hand**, in `runbook/runbooks/web-client-deploy.md`")).toBe(false);
    expect(claimsCi("`pre-commit` (**never in CI**)")).toBe(false);
    expect(claimsCi("`pre-commit` (private tree; public CI cannot read `docs/dev`)")).toBe(false);
    expect(claimsCi("`pre-commit` (companion required)")).toBe(false);
  });

  it("keeps a CI step claim even when the same cell also says by hand", () => {
    // `check-bundle-record.mjs` in the real roster: the history gate is CI, the
    // `--has` precondition is by hand. Reading that row as "no CI claim" is how
    // its step went missing.
    expect(
      claimsCi(
        "CI `bundle-record` for the append-only half. The `--has` precondition is **by hand**, in the runbook",
      ),
    ).toBe(true);
  });
});

describe("mentions", () => {
  it("does not let a longer file name satisfy a shorter one", () => {
    expect(mentions("run node scripts/check-twin-drift-ratchet.mjs", "check-twin-drift.mjs")).toBe(
      false,
    );
    expect(mentions("run node scripts/check-twin-drift.mjs", "check-twin-drift.mjs")).toBe(true);
  });
});

describe("rowKind", () => {
  it("tells the three shapes apart", () => {
    expect(rowKind("scripts/lib/ci-workflows.mjs")).toBe("library");
    expect(rowKind("tests/stories/a11yLevels.test.tsx")).toBe("test");
    expect(rowKind("check-real-ci.mjs")).toBe("guard");
  });
});

describe("audit", () => {
  it("names a row that claims a CI gate nothing runs", () => {
    const { failures } = audit({
      rows: parse([row("check-lying.mjs", "`pre-commit` + CI `pnpm-build`")]),
      corpus: corpus(),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("check-lying.mjs");
    expect(failures[0]).toContain("claims CI");
  });

  it("accepts a row whose guard the shared battery really runs", () => {
    const { failures, verified } = audit({
      rows: parse([row("check-real-ci.mjs", "`pre-commit` + CI `pnpm-build`")]),
      corpus: corpus(),
    });
    expect(failures).toEqual([]);
    expect(verified).toHaveLength(1);
  });

  it("accepts a row whose guard a CI-invoked pnpm script reaches", () => {
    const { failures } = audit({
      rows: parse([row("check-via-build.mjs", "CI `pnpm-build`")]),
      corpus: corpus(),
    });
    expect(failures).toEqual([]);
  });

  it("accepts a test row through the vitest step rather than a filename", () => {
    const { failures } = audit({
      rows: parse([row("tests/stories/a11yLevels.test.tsx", "`pnpm stories:test` (CI `vitest`)")]),
      corpus: corpus(),
    });
    expect(failures).toEqual([]);
  });

  it("fails a test row when no CI-invoked script runs vitest", () => {
    const { failures } = audit({
      rows: parse([row("tests/stories/a11yLevels.test.tsx", "`pnpm stories:test` (CI `vitest`)")]),
      corpus: corpus({ runsVitest: false }),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("no CI-invoked script runs vitest");
  });

  it("accepts a library row when one of its importers is gated, and fails it when none is", () => {
    const rows = parse([
      row("scripts/lib/ci-workflows.mjs", "`pre-commit` + CI `pnpm-build`", "the roster behind x"),
    ]);
    expect(audit({ rows, corpus: corpus() }).failures).toEqual([]);

    const { failures } = audit({
      rows,
      corpus: corpus({ importers: () => ["scripts/check-nobody-runs.mjs"] }),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("no importer of it is CI-covered");
  });

  it("does not verify a row that makes no CI claim", () => {
    const { failures, skipped } = audit({
      rows: parse([row("check-by-hand.mjs", "**by hand**, per release")]),
      corpus: corpus(),
    });
    expect(failures).toEqual([]);
    expect(skipped).toHaveLength(1);
  });
});
