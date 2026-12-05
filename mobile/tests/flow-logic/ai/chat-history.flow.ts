// Flow-logic: the phone's conversation history (myne-md/myne#675, task 13).
//
// Headless Chromium + mock IPC. NOT end-to-end (see the config header): the
// agent never runs here (`agent_start` records rather than answers), so what
// this file drives is the history surface: list, continue-last, open, new
// chat, rename, delete-with-confirm, against a stateful chats mock. Sending
// (append on settle) is unit-covered in `AiChatFlow.test.tsx`; the background
// flush is unit-covered in `chatHistory.test.ts`.

import { test, expect, type Page } from "@playwright/test";
import { installMockIpc } from "../mock-ipc";

const ROWS = [
  { id: "a1", created_at: 100, title: "Older chat", updated_at: 100, version: 1 },
  { id: "b2", created_at: 200, title: "Newer chat", updated_at: 300, version: 2 },
];

const PAYLOADS: Record<string, string> = {
  a1: JSON.stringify({
    turns: [
      { id: "h1", kind: "text", role: "user", text: "older question" },
      { id: "h2", kind: "text", role: "assistant", text: "older answer" },
    ],
  }),
  b2: JSON.stringify({
    turns: [
      { id: "h3", kind: "text", role: "user", text: "newer question" },
      { id: "h4", kind: "text", role: "assistant", text: "newer answer" },
    ],
  }),
};

/** A conversation long enough to overflow the phone: 40 turns is ~4 screens. */
const LONG_ROWS = [
  { id: "a1", created_at: 100, title: "Older chat", updated_at: 100, version: 1 },
  { id: "b2", created_at: 200, title: "Newer chat", updated_at: 300, version: 2 },
];

const LONG_PAYLOADS: Record<string, string> = {
  a1: PAYLOADS.a1!,
  b2: JSON.stringify({
    turns: Array.from({ length: 40 }, (_, i) => ({
      id: `t${i}`,
      kind: "text",
      role: i % 2 === 0 ? "user" : "assistant",
      text: `turn ${i} of a conversation that is longer than the screen`,
    })),
  }),
};

async function openChatTab(page: Page) {
  await page.goto("/");
  await page.getByTestId("workspace.tab-chat").click();
}

test.describe("phone conversation history", () => {
  test("lists the roster newest-first", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: ROWS, payloads: PAYLOADS },
    });
    await openChatTab(page);

    await page.getByTestId("ai.sidebar-open").click();
    const rows = page.getByTestId("ai.conversation-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Newer chat");
    await expect(rows.nth(1)).toContainText("Older chat");
  });

  test("continues the newest conversation on mount", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: ROWS, payloads: PAYLOADS },
    });
    await openChatTab(page);

    // No sheet opened: the transcript already shows the newest turns.
    const turns = page.getByTestId("ai.history-turn");
    await expect(turns.nth(0)).toContainText("newer question");
    await expect(turns.nth(1)).toContainText("newer answer");
  });

  test("opens an older conversation from the sheet", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: ROWS, payloads: PAYLOADS },
    });
    await openChatTab(page);
    await expect(page.getByTestId("ai.history-turn").nth(0)).toContainText("newer question");

    await page.getByTestId("ai.sidebar-open").click();
    await page.getByTestId("ai.conversation-row").nth(1).getByTestId("ai.conversation-open").click();

    const turns = page.getByTestId("ai.history-turn");
    await expect(turns.nth(0)).toContainText("older question");
    await expect(turns.nth(1)).toContainText("older answer");
  });

  test("lands on the last message when a chat opens or is switched", async ({ page }) => {
    // Owner, 2026-12-05: "ai chat en tepeden açılıyor, chat değiştirince mobilde
    // burda son mesaja kaymış olmalı". A conversation is read at its newest turn,
    // so opening one must not start at the oldest; asserted against the real
    // scroller in a real browser, because jsdom has no layout and cannot tell the
    // difference between scrolled and not.
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: LONG_ROWS, payloads: LONG_PAYLOADS },
    });
    await openChatTab(page);

    const turns = page.getByTestId("ai.history-turn");
    await expect(turns).toHaveCount(40);
    // On mount the newest conversation is already open, at its newest turn.
    await expect(turns.last()).toBeInViewport();
    await expect(turns.first()).not.toBeInViewport();

    // Switch to the short one and back: the switch lands at the bottom again.
    await page.getByTestId("ai.sidebar-open").click();
    await page.getByTestId("ai.conversation-row").nth(1).getByTestId("ai.conversation-open").click();
    await expect(turns).toHaveCount(2);
    await expect(turns.first()).toBeInViewport();

    await page.getByTestId("ai.sidebar-open").click();
    await page.getByTestId("ai.conversation-row").nth(0).getByTestId("ai.conversation-open").click();
    await expect(turns).toHaveCount(40);
    await expect(turns.last()).toBeInViewport();
    await expect(turns.first()).not.toBeInViewport();
  });

  test("keeps the search field and the close control pinned while the roster scrolls", async ({ page }) => {
    // Owner, 2026-12-05: "sidebarda search + close kısmı sticky olmalı mobilde".
    // Both used to be the first children of the scroller, so a long roster took
    // the search box AND the way out of the drawer off screen.
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: `r${i}`,
      created_at: i,
      title: `conversation ${i}`,
      updated_at: i,
      version: 1,
    }));
    await installMockIpc(page, { prefs: { ai_enabled: true }, chats: { rows, payloads: {} } });
    await openChatTab(page);
    await page.getByTestId("ai.sidebar-open").click();
    await expect(page.getByTestId("ai.conversation-row")).toHaveCount(40);

    await page.getByTestId("ai.history-body").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    // The list really moved (the first row left the viewport), and the two
    // controls stayed where the thumb expects them.
    await expect(page.getByTestId("ai.conversation-row").first()).not.toBeInViewport();
    await expect(page.getByTestId("ai.history-search")).toBeInViewport();
    await expect(page.getByTestId("ai.history-close")).toBeInViewport();
  });

  test("new chat clears the transcript", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: ROWS, payloads: PAYLOADS },
    });
    await openChatTab(page);
    await expect(page.getByTestId("ai.history-turn").nth(0)).toContainText("newer question");

    await page.getByTestId("ai.sidebar-open").click();
    await page.getByTestId("ai.history-new-chat").click();
    await expect(page.getByTestId("ai.history-turn")).toHaveCount(0);
    await expect(page.getByTestId("ai.chat-empty")).toBeVisible();
  });

  test("renames through the binding and refreshes the row", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: ROWS, payloads: PAYLOADS },
    });
    await openChatTab(page);
    await page.getByTestId("ai.sidebar-open").click();
    // **Rename lives behind the row's three-dot menu now** (myne-md/myne#848).
    await page.getByTestId("ai.conversation-row").nth(0).getByTestId("ai.conversation-menu").click();
    await page.getByTestId("ai.conversation-rename").click();
    await page.getByTestId("ai.conversation-rename-input").fill("Renamed chat");
    await page.getByTestId("ai.conversation-rename-confirm").click();
    await expect(page.getByTestId("ai.conversation-row").nth(0)).toContainText("Renamed chat");
  });

  test("deletes only after the confirm tap, and the row stays gone", async ({ page }) => {
    await installMockIpc(page, {
      prefs: { ai_enabled: true },
      chats: { rows: ROWS, payloads: PAYLOADS },
    });
    await openChatTab(page);
    await page.getByTestId("ai.sidebar-open").click();
    await page.getByTestId("ai.conversation-row").nth(0).getByTestId("ai.conversation-menu").click();
    await page.getByTestId("ai.conversation-delete").click();
    // Armed, not deleted: the row is still there awaiting confirm.
    await expect(page.getByTestId("ai.conversation-row")).toHaveCount(2);
    await page.getByTestId("ai.conversation-delete-confirm").click();
    await expect(page.getByTestId("ai.conversation-row")).toHaveCount(1);
    await expect(page.getByTestId("ai.conversation-row").nth(0)).toContainText("Older chat");
  });

  test("shows the empty state when the roster is empty", async ({ page }) => {
    await installMockIpc(page, { prefs: { ai_enabled: true } });
    await openChatTab(page);
    await page.getByTestId("ai.sidebar-open").click();
    // Scoped to the sheet: the flow body renders its own empty state while
    // no conversation is open, so an unscoped lookup matches twice.
    await expect(
      page.getByTestId("ai.history-sheet").getByTestId("ai.history-empty"),
    ).toBeVisible();
  });
});
