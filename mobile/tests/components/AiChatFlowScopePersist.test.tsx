// @vitest-environment jsdom
//
// The two transcript rules the scope sheet's edge cases own (regression cover
// for the review findings on the mobile AI surface rebuild):
//
//  1. A run that asks to widen a SECOND time is still paused. Nothing may be
//     written yet: the pair would be persisted as already drawn and the final
//     answer of the leg the user approves would never reach the transcript.
//  2. Declining a scope request ENDS the run without an answer, but the question
//     the user typed still happened. It persists with the sentence the run
//     stopped on rather than vanishing from history.
//
// `chatHistory` is the write surface `persistPair` uses, so it is the one mocked
// and asserted here; `agent-run` comes from the shared helper, which carries the
// complete binding set.

import i18n from "@myne/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { clearAgent } from "@myne/agent-store";
import type { AgentRunView } from "@myne/agent-protocol";

import {
  agentApproveScope,
  agentCancel,
  agentPreviewGrant,
  agentRunModule,
  agentStart,
  resetAgentRunMock,
} from "../helpers/agentRunMock";

vi.mock("../../src/lib/agent-run", () => agentRunModule());

const stageTranscript = vi.fn();
const flushPendingTranscript = vi.fn(async () => "conversation-1");
vi.mock("../../src/lib/chatHistory", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    stageTranscript: (id: string | null, turns: unknown) => stageTranscript(id, turns),
    flushPendingTranscript: () => flushPendingTranscript(),
  };
});

const prefs = { ai_provider: "openrouter" as string | null };
vi.mock("../../src/lib/use-prefs", () => ({
  usePrefs: () => ({ prefs }),
}));

const { AiChatFlow } = await import("../../src/app/flows/AiChatFlow");

const VIEW: AgentRunView = { runId: "run-1", scopeTotal: 4 };
const TASK = "align the wording";

function startAwaitingScope(): void {
  agentStart.mockImplementation(
    (
      _t: string,
      _g: unknown,
      _lang: unknown,
      _hist: unknown,
      _settings: unknown,
      _attachments: unknown,
      onOpen: (v: AgentRunView) => void,
    ) => {
      onOpen(VIEW);
      return Promise.resolve({
        view: VIEW,
        proposal: { edits: [], newNotes: [], summary: "" },
        end: {
          kind: "awaitingScope" as const,
          request: { kind: "folder" as const, folder: "Drafts" },
          reason: "older drafts",
        },
        iterations: 1,
        notesRead: 0,
        charsOffDevice: 900,
        excludedCount: 0,
      });
    },
  );
}

function finishedLeg(summary: string) {
  return {
    view: VIEW,
    proposal: { edits: [], newNotes: [], summary },
    end: { kind: "finished" as const },
    iterations: 1,
    notesRead: 3,
    charsOffDevice: 2000,
    excludedCount: 0,
  };
}

beforeEach(() => {
  resetAgentRunMock();
  stageTranscript.mockReset();
  flushPendingTranscript.mockClear();
  agentPreviewGrant.mockResolvedValue({
    noteCount: 12,
    excludedCount: 2,
    unknownCount: 0,
    newTotal: 16,
  });
  prefs.ai_provider = "openrouter";
  clearAgent();
});
afterEach(cleanup);

describe("AiChatFlow scope persistence", () => {
  it("writes nothing while a second scope request is still paused, then writes the answer", async () => {
    startAwaitingScope();
    // The approved leg asks AGAIN: the run is still paused, not settled.
    agentApproveScope.mockResolvedValue({
      view: VIEW,
      proposal: { edits: [], newNotes: [], summary: "" },
      end: {
        kind: "awaitingScope" as const,
        request: { kind: "folder" as const, folder: "Archive" },
        reason: "older still",
      },
      iterations: 1,
      notesRead: 1,
      charsOffDevice: 1000,
      excludedCount: 0,
    });
    render(<AiChatFlow grant={{ kind: "folder", value: "Projects" }} />);
    fireEvent.change(screen.getByTestId("ai.composer-input"), { target: { value: TASK } });
    fireEvent.click(screen.getByTestId("ai.composer-send"));

    await waitFor(() => expect(screen.getByTestId("agentScope.dialog")).toBeTruthy());
    fireEvent.click(screen.getByTestId("agentScope.approve"));
    await waitFor(() => expect(agentApproveScope).toHaveBeenCalledTimes(1));

    // The second question is on screen again, and no turn was written: the
    // question is still held for the leg that finally settles.
    await waitFor(() => expect(screen.getByTestId("agentScope.dialog")).toBeTruthy());
    expect(stageTranscript).not.toHaveBeenCalled();

    // The next approval finishes. The pair is written exactly once, and it
    // carries the ORIGINAL question rather than an empty one.
    agentApproveScope.mockResolvedValue(finishedLeg("Consistent now."));
    fireEvent.click(screen.getByTestId("agentScope.approve"));
    await waitFor(() => expect(stageTranscript).toHaveBeenCalledTimes(1));
    const [conversationId, turns] = stageTranscript.mock.calls[0];
    expect(conversationId).toBeNull();
    expect(turns[0]).toMatchObject({ role: "user", text: TASK });
    expect(turns[1]).toMatchObject({ role: "assistant" });
    await waitFor(() => expect(flushPendingTranscript).toHaveBeenCalled());
  });

  it("persists the held question when the scope request is declined", async () => {
    startAwaitingScope();
    agentCancel.mockResolvedValue(true);
    render(<AiChatFlow grant={{ kind: "folder", value: "Projects" }} />);
    fireEvent.change(screen.getByTestId("ai.composer-input"), { target: { value: TASK } });
    fireEvent.click(screen.getByTestId("ai.composer-send"));

    await waitFor(() => expect(screen.getByTestId("agentScope.dialog")).toBeTruthy());
    fireEvent.click(screen.getByTestId("agentScope.decline"));

    // The run is cancelled, and the question still lands in history with the
    // sentence the loop stopped on.
    expect(agentCancel).toHaveBeenCalledWith("run-1");
    await waitFor(() => expect(stageTranscript).toHaveBeenCalledTimes(1));
    const [, turns] = stageTranscript.mock.calls[0];
    expect(turns[0]).toMatchObject({ role: "user", text: TASK });
    expect(turns[1]).toMatchObject({
      role: "assistant",
      text: i18n.t("agent.progress.legFailed"),
      error: true,
    });
  });
});
