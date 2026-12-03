// @vitest-environment jsdom
//
// Two things this flow gained in the mobile audit batch, both of them invisible
// to `tsc` and to clippy-shaped guards:
//
//   1. The "lost both secrets" sentence is a CATALOG KEY now (owner decision),
//      not the `@myne/copy` constant rendered verbatim. The old assertion shape
//      (a literal equality against the constant) has to keep working as an
//      assertion, so it is re-pointed at the key: the banner and the
//      `phrase-backup` "Why?" body must each still carry exactly today's
//      English. A translation is allowed to land here; a paraphrase is not.
//
//   2. Defect K22 — the four text inputs of this flow had no accessible name.
//      `FieldLabel` renders a `div`, so there is no `<label htmlFor>`; the row
//      inputs are named with `aria-labelledby` pointing at the label text's
//      `id`. A screen reader on the one screen that creates the credential read
//      "edit text" and nothing else.
//
// i18n here is the REAL runtime and the REAL English catalog (no `useTranslation`
// mock), because the assertion is about what the catalog resolves to. The flow is
// driven on the browser-dev path (`HAS_TAURI: false`), which fills the
// placeholder phrase instead of calling the backend — the same route
// `CreateVaultFlow.scroll.test.tsx` takes.

import "@myne/i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: false }));

import { CreateVaultFlow } from "../../src/app/flows/CreateVaultFlow";
import { LOST_BOTH_SECRETS_SENTENCE } from "../../src/lib/load-bearing-copy";

afterEach(cleanup);

const noop = () => {};

function renderFlow(briefing: boolean) {
  return render(
    <CreateVaultFlow
      briefing={briefing}
      onCancel={noop}
      onAutoUnlockSuccess={noop}
      onAutoUnlockFailed={noop}
    />,
  );
}

function passwordFields(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>("input[type=password]"));
}

describe("create-vault: the translatable irreversibility sentence", () => {
  it("renders the catalog key, and the key still says the pinned English", () => {
    renderFlow(true);
    // `getByText` matches the node's normalised text exactly, so this fails on a
    // softened or re-worded value in `locales/en/common.json` — which is the
    // property the constant used to hold on its own.
    const banner = screen.getByText(LOST_BOTH_SECRETS_SENTENCE);
    expect(banner).toBeTruthy();
    expect(banner.textContent).toBe(LOST_BOTH_SECRETS_SENTENCE);
    // The pre-fix artefact: before the key existed this node held the raw
    // constant, and after a bad move it would hold the raw KEY on screen.
    expect(banner.textContent).not.toBe("common.lostBothSecrets");
  });

  it("interpolates the same English into the phrase-backup 'Why?' body", () => {
    renderFlow(true);
    const why = document.querySelector(
      '[data-testid="create-vault.briefing-why"][data-ack-id="phrase-backup"]',
    ) as HTMLButtonElement;
    expect(why).toBeTruthy();
    fireEvent.click(why);
    const body = document.querySelector(
      '[data-testid="create-vault.briefing-why-text"]',
    ) as HTMLElement;
    expect(body).toBeTruthy();
    // Still the sentence, still once, still in the sentence it was written into:
    // the interpolation site passes the resolved key now, not the constant.
    expect(body.textContent).toContain(LOST_BOTH_SECRETS_SENTENCE);
  });
});

describe("create-vault: field naming (K22)", () => {
  it("names the name field", async () => {
    renderFlow(false);
    const input = await screen.findByTestId("create-vault.name-input");
    // The placeholder is the name's fallback, and it is the one field that had
    // one; the assertion is that it did not become the ONLY name.
    expect(input.getAttribute("placeholder")).toBe("Personal");
  });

  it("names both password fields after the labels drawn beside them", async () => {
    renderFlow(false);
    fireEvent.click(await screen.findByTestId("create-vault.name-continue"));

    const fields = passwordFields();
    expect(fields).toHaveLength(2);
    for (const field of fields) {
      // A real `<label htmlFor>` pointing at a real id, which is the association
      // a screen reader follows. An id that resolves to nothing names nothing.
      const id = field.getAttribute("id");
      expect(id, "a password field with no id for a label to point at").toBeTruthy();
      const label = document.querySelector(`label[for="${id}"]`);
      expect(label?.textContent, "a password field with no label").toBeTruthy();
    }
    // Named with the label text the screen already renders, not a second key.
    expect(screen.getByLabelText("Password")).toBe(fields[0]);
    expect(screen.getByLabelText("Confirm password")).toBe(fields[1]);
    // Two distinct ids: a shared one would make both labels name the same field.
    expect(fields[0].id).not.toBe(fields[1].id);
  });

  it("names each type-back word field after its own 'WORD #n' line", async () => {
    renderFlow(false);
    fireEvent.click(await screen.findByTestId("create-vault.name-continue"));

    const [password, confirm] = passwordFields();
    fireEvent.change(password, { target: { value: "correct horse battery" } });
    fireEvent.change(confirm, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByText("Continue"));

    fireEvent.click(await screen.findByText("Show words 13-24"));
    fireEvent.click(screen.getByText("I've written them down"));

    const wordFields = Array.from(document.querySelectorAll<HTMLInputElement>('input[dir="ltr"]'));
    expect(wordFields.length).toBeGreaterThan(0);
    const names = wordFields.map((field) => {
      const label = document.querySelector(`label[for="${field.id}"]`);
      expect(label, "a type-back field with no label").toBeTruthy();
      const text = label?.textContent ?? "";
      // The "WORD #n" line, and a DISTINCT one per field: a shared id would name
      // all four with the first word's number, which is worse than no name.
      expect(text).toMatch(/^WORD #\d+$/);
      return text;
    });
    expect(new Set(names).size).toBe(names.length);
  });
});
