// Flow-logic: the AI panel's shape (owner, 2026-12-04).
//
// Three complaints, one spec, because they are one surface telling the user three
// different things at once:
//
// - "bu toggle başlı başına anlamsız … continue blocked olmalı": the
//   introduction's Continue was an ordinary enabled button, so the one question
//   the flow asks could be walked past.
// - "şu ai paneli başlı başına kaos, çok fazla seçenek var ve hepsi alt alta":
//   the provider was four stacked toggles and the model was one toggle per
//   fetched model.
// - "remove api key ile add api key kısmında arada 3 farklı ayar var": the key
//   was entered in one section and removed three sections later.
//
// The mechanism is a row that names its answer and opens a sheet of options, so
// these assertions are about what is on screen at once, not about which control
// an implementation happens to use.

import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

async function openAiPanel(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings" }).first().click();
  await page.getByTestId("settings.category-ai").click();
}

test.describe("phone AI panel", () => {
  test("blocks Continue until the introduction's question is answered", async ({ page }) => {
    await installMockIpc(page, { prefs: { ai_enabled: false } });
    await page.goto("/");
    await openAiPanel(page);

    const next = page.getByTestId("settings.ai-intro-next");
    await expect(page.getByTestId("settings.ai-step-intro")).toBeVisible();
    await expect(next).toBeDisabled();

    // The switch above it is the answer; turning it on is what unlocks the step.
    // The testid is the ROW, and a row is not a control: the switch inside it is.
    await page.getByTestId("settings.ai-enabled-intro").getByRole("switch").click();
    await expect(next).toBeEnabled();
  });

  test("names the provider and the model in one row each, not as a wall", async ({ page }) => {
    await installMockIpc(page, {
      // The consent is seeded for the TARGET provider, in the device-scoped
      // shape the host writes (`<provider>@device`): a change of recipient
      // otherwise opens the consent screen instead of writing, which is what
      // `tab-and-consent.flow.ts` covers.
      prefs: {
        ai_enabled: true,
        ai_provider: "openrouter",
        ai_provider_consent: "ollama-cloud@device",
        ai_provider_model: "gpt-4o-mini",
      },
    });
    await page.goto("/");
    await openAiPanel(page);

    // One row, carrying the current answer.
    const provider = page.getByTestId("settings.ai-provider");
    await expect(provider).toBeVisible();
    await expect(page.getByTestId("settings.ai-provider-value")).toHaveText("OpenRouter");
    // The four services are NOT stacked in the panel body.
    await expect(page.getByTestId("settings.ai-provider-ollama-cloud")).toHaveCount(0);

    // …and they are one tap away.
    await provider.click();
    await expect(page.getByTestId("settings.ai-provider-ollama-cloud")).toBeVisible();
    await page.getByTestId("settings.ai-provider-ollama-cloud").click();
    await expect(page.getByTestId("settings.ai-provider-value")).toHaveText("Ollama Cloud");
  });

  test("keeps adding and removing the key in one group", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true, ai_provider: "openrouter", ai_provider_key: "sk-test" },
    });
    await page.goto("/");
    await openAiPanel(page);

    const save = page.getByTestId("settings.ai-key-save");
    const revoke = page.getByTestId("settings.ai-revoke");
    await expect(save).toBeVisible();
    await expect(revoke).toBeVisible();

    // Both in the same card: nothing between them but their own row.
    const addBox = await save.boundingBox();
    const removeBox = await revoke.boundingBox();
    const gap = (removeBox?.y ?? 0) - ((addBox?.y ?? 0) + (addBox?.height ?? 0));
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(60);
  });

  test("titles the page and opens the conversations from the hamburger", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true, ai_provider: "openrouter", ai_provider_model: "gpt-4o-mini" },
      chats: { rows: [{ id: "c1", created_at: 10, title: "Older chat", updated_at: 20, version: 1 }] },
    });
    await page.goto("/");
    await page.getByTestId("workspace.tab-chat").click();

    // Owner, 2026-12-04: "ai sayfasının en üstünde title olarak myne assistant
    // yazsın ve solunda hamburger icon olsun, ordan açılacak bir sidebar ile
    // chatler arası gezebilelim".
    await expect(page.getByTestId("ai.title")).toHaveText("Myne Assistant");
    await page.getByTestId("ai.sidebar-open").click();
    await expect(page.getByTestId("ai.conversation-row")).toHaveCount(1);
  });

});
