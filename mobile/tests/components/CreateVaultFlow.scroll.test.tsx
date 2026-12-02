// @vitest-environment jsdom
//
// The three onboarding steps that could not scroll (card K05).
//
// `.m-screen` clamps its own overflow (`mobile/src/styles/mobile.css`) and the
// document is pinned while the app is locked, so a STEP whose body is a plain
// full-height div has exactly one scroll container and it is not the one holding
// the fields. A field that ends up below the fold there is unreachable: the
// keyboard opens, the user types blind, and on the password and 24-word
// type-back steps that is the whole credential.
//
// The name, password and type-back bodies were the only three that rendered a
// bare `flex: 1` div while every sibling step rendered `ScreenScroll`. This spec
// walks all three and asserts the field it asks the user to type into lives
// inside a `.m-scroll`, which is the only thing that makes it reachable. It also
// pins the `scroll-margin-block` on the shared field shell: without it the focus
// scroll parks the field flush against the footer bar, and on the type-back step
// the error line under the shell sits entirely off screen.
//
// The flow is driven with `HAS_TAURI: false`, this tree's browser-dev path: the
// encrypting step fills the placeholder phrase instead of calling the backend,
// which is what lets the type-back step be reached without a native host at all.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/lib/app-window", () => ({ HAS_TAURI: false }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { CreateVaultFlow } from "../../src/app/flows/CreateVaultFlow";

afterEach(cleanup);

function renderFlow() {
  return render(
    <CreateVaultFlow
      briefing={false}
      onCancel={() => {}}
      onAutoUnlockSuccess={() => {}}
      onAutoUnlockFailed={() => {}}
    />,
  );
}

/** The scroll region that carries a field, or `null` when the step has none. */
function scrollerFor(element: Element): Element | null {
  return element.closest(".m-scroll");
}

function newPasswordFields(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>("input[type=password]"));
}

describe("create-vault steps scroll (card K05)", () => {
  it("puts the name field inside a scroll region", async () => {
    renderFlow();

    const input = await screen.findByTestId("create-vault.name-input");
    expect(scrollerFor(input)).not.toBeNull();
    // The clearance is on the SHELL, not on this one input: the whole point is
    // that the four field rows of this flow cannot drift apart.
    const shell = input.parentElement;
    expect(shell?.getAttribute("style")).toContain("scroll-margin-block");
  });

  it("puts the password fields inside a scroll region", async () => {
    renderFlow();
    fireEvent.click(await screen.findByTestId("create-vault.name-continue"));

    const fields = newPasswordFields();
    expect(fields).toHaveLength(2);
    for (const field of fields) {
      expect(scrollerFor(field)).not.toBeNull();
      expect(field.parentElement?.getAttribute("style")).toContain("scroll-margin-block");
    }
  });

  it("puts the type-back fields inside a scroll region", async () => {
    renderFlow();
    fireEvent.click(await screen.findByTestId("create-vault.name-continue"));

    // A password long enough for the step to release Continue. The placeholder
    // phrase path then lands on the kit, which is where the type-back is entered
    // from.
    const [password, confirm] = newPasswordFields();
    fireEvent.change(password, { target: { value: "correct horse battery" } });
    fireEvent.change(confirm, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByText("common.continue"));

    fireEvent.click(await screen.findByText("createVault.showSecondHalf"));
    fireEvent.click(screen.getByText("createVault.writtenThemDown"));

    const wordFields = Array.from(document.querySelectorAll<HTMLInputElement>('input[dir="ltr"]'));
    expect(wordFields.length).toBeGreaterThan(0);
    for (const field of wordFields) {
      expect(scrollerFor(field)).not.toBeNull();
      expect(field.parentElement?.getAttribute("style")).toContain("scroll-margin-block");
    }
  });
});
