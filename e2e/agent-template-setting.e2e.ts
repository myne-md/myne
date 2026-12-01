// A template setting and a template value that resolves to nothing, end to end
// (myne#82). Drives the `agentReview.setting*` testids on the real tauri-driver
// harness, against the **`local-inference-stub` build variant**, so it runs only
// when the AI-feature binary is under test, gated on `MYNE_E2E_AI=1` exactly like
// its `agent-run.e2e.ts` siblings.
//
//   ag10: a run asked to point the weekly notes at the "Weekly" template stores
//         that template's NOTE ID, not the title it was given; the review row
//         reads as a name; and a second run naming a template that does not exist
//         is refused BEFORE a review row exists.
//
// **The two halves are one scenario because they are one rule.** The value is
// resolved at proposal time (decision 0676), so "the title becomes an id" and "a
// name that resolves to nothing never reaches the card" are the same code path
// seen from both ends. Asserting only the first would pass for a build that
// resolves nothing and stores the title.
//
// **The id is asserted against the APP's own reader, not against a regex.** The
// stored value must be a note id, and the Settings surface must resolve it back
// to the template the user picked; together those are what "Open weekly note can
// find its template" means. A UUID-shape assertion alone would pass for a build
// that stored the id of some other note.
//
// KDF: weak generator fixture (SYNC-9: params are vault.meta-resident).

import { describe, expect, it } from "vitest";

import { describeE2E, scenario } from "./support/scenario";
import { seedVault } from "./support/fixtures";
import {
  clickByTestId,
  closeSettings,
  createNote,
  dismissImporterOffer,
  enableAi,
  openSettings,
  pageSeatInvoke,
  runPaletteAction,
  selectSettingsTopic,
  typeIntoEditor,
  unlockToEditor,
  waitForSaved,
} from "./support/flows";
import { testIdSelector } from "./support/webdriver";
import type { Session } from "./support/webdriver";

/** Only run when the binary under test is the AI-feature build. */
const aiDescribe = process.env.MYNE_E2E_AI === "1" ? describeE2E : describe.skip;

async function openComposer(session: Session): Promise<void> {
  await runPaletteAction(session, "ai.open-chat", "chat");
  await session.waitForElement(testIdSelector("ai.composer"), { timeoutMs: 15_000 });
  await session.waitForElement(testIdSelector("ai.composer-scope"), { timeoutMs: 5_000 });
}

/** The vault's `periodic_notes` map, through production IPC from the page seat. */
async function periodicNotes(
  session: Session,
): Promise<Record<string, string>> {
  const result = await pageSeatInvoke(session, "plugin:prefs|prefs_read", {}, 10_000);
  return (
    (result.ok as { periodic_notes?: Record<string, string> })?.periodic_notes ?? {}
  );
}

/** Ask the composer something and wait for whatever the run produces. */
async function ask(session: Session, task: string): Promise<void> {
  const input = await session.byTestId("ai.composer-input");
  await input.click();
  await input.sendKeys(task);
  await (await session.byTestId("ai.composer-send")).click();
}

/** Create a template through the Templates manager. */
async function createTemplate(session: Session, name: string): Promise<void> {
  await runPaletteAction(session, "templates.manage", "template");
  await session.waitForElement(testIdSelector("templates.pane"), { timeoutMs: 10_000 });
  await clickByTestId(session, "templates.new");
  const field = await session.byTestId("templates.new-name");
  await field.click();
  await field.sendKeys(name);
  await clickByTestId(session, "templates.new-create");
  // **A successful create opens the new note and takes the manager with it**, so
  // there is no `templates.row` to wait for: that row exists only while the
  // manager is mounted, which on the success path it no longer is. The manager
  // disappearing is the success signal.
  await session.waitUntil(
    async () => {
      const panes = await session.byTestIdAll("templates.pane");
      return panes.length === 0 ? true : null;
    },
    { label: "the templates manager to close after create", timeoutMs: 10_000 },
  );
}

aiDescribe("ag10 template setting → review → approve → the note id is stored", () => {
  // Vault-count precondition: 1 (+1 template created in the flow). Requires the
  // local-inference-stub build.
  it("stores the template's id for a title, and refuses a name that resolves to nothing", async () => {
    let password = "";
    await scenario(
      "ag10-agent-template",
      { seed: (dir) => void (password = seedVault(dir).password) },
      async (app) => {
        const s = app.session;
        await unlockToEditor(s, password);
        await dismissImporterOffer(s);

        // The template has to exist before a run can be pointed at it, and it
        // has to be created the way a user creates one.
        await createTemplate(s, "Weekly");

        // A note open, so the AI tab has a pane to live in.
        await createNote(s, "ag10notebeta3k8m1q7w5e9r2t6yz");
        await typeIntoEditor(s, "alpha beta gamma");
        await waitForSaved(s);
        await enableAi(s);
        await openComposer(s);

        await ask(s, "point my weekly template at Weekly");
        try {
          await s.waitForElement(testIdSelector("agentReview.screen"), {
            timeoutMs: 30_000,
          });
        } catch (e) {
          const page = await s.execute<string>("return document.body.innerText");
          throw new Error(
            `${(e as Error).message}\n  the page said: ${JSON.stringify(page?.slice(0, 1200))}`,
          );
        }

        const rows = await s.byTestIdAll("agentReview.settingChange");
        expect(rows.length, "one template row").toBe(1);
        const settingId = await rows[0]!.attribute("data-setting-id");
        expect(settingId).toBe("editor.weekly-notes-template");
        // The row reads as the template's NAME, not as two ids (task 6).
        const line = await (await s.byTestId("agentReview.settingChange.value")).textContent();
        expect(line).toContain("Weekly");

        await clickByTestId(s, "agentReview.settingApply");

        // The stored value is a note id, and the app resolves it back.
        const stored = (await periodicNotes(s))["weekly.template"] ?? "";
        expect(stored).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );
        // The Settings surface renders the same pointer, so a build that stored
        // some other note's id fails here rather than looking plausible. The
        // control is a `SearchableSelect`: the testid sits on its trigger button
        // and the trigger's text is the selected option's label, so a native
        // `options` read is not available here.
        await openSettings(s, "editor");
        await selectSettingsTopic(s, "editor", "periodic");
        // The panel draws ONE period at a time and opens on daily, so the weekly
        // control is not mounted until the switcher moves there.
        await clickByTestId(s, "settings.periodic-period-weekly");
        const picker = await s.byTestId("settings.weekly-template-select");
        expect(
          await picker.textContent(),
          "the picker shows the template the pointer names",
        ).toContain("Weekly");
        await closeSettings(s);

        // ── the refusal half, in the same scenario ──────────────────────────
        // A name nothing carries must be refused BEFORE the card. The refusal
        // sentence itself goes back to the MODEL (`setting.rs`'s tests pin it),
        // so what this scenario can see is the outcome: the run settles with no
        // proposal to approve and nothing written.
        await ask(s, "point it at the template that does not exist");
        // The run's own summary is the settle signal. The stub build authors it
        // (this file is gated on that build), and the assertions below are what
        // the scenario is for.
        await s
          .waitUntil(
            async () => {
              const page = await s.execute<string>("return document.body.innerText");
              return page?.includes("stub template refusal run") ? true : null;
            },
            { label: "the refusal run to settle", timeoutMs: 30_000 },
          )
          .catch(async (e) => {
            const page = await s.execute<string>("return document.body.innerText");
            throw new Error(
              `${(e as Error).message}\n  the page said: ${JSON.stringify(page?.slice(0, 1200))}`,
            );
          });
        expect(await s.byTestIdAll("agentReview.settingChange")).toHaveLength(0);
        // And nothing was written: the pointer is still the one the first run
        // stored.
        expect((await periodicNotes(s))["weekly.template"]).toBe(stored);
      },
    );
  });
});
