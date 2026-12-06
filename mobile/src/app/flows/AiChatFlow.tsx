// The mobile AI destination (myne-md/myne#457, myne-md/myne#456).
//
// **One composer and one mode.** There is no Ask/Edit control, because there is
// no Ask: `design-notes/ai/0524` collapsed the two into one, so every message
// starts an agent run and a question is answered by the run's finish summary.
// A mode switch here would be offering a choice the host does not have.
//
// **The run state is NOT this component's.** It lives in `@myne/agent-store`,
// which is module-scope and shared verbatim with desktop: the epoch guards, the
// leg-base accumulation and the rejection sets are rules, and a second copy of
// a rule is a second version of it. That the store outlives every unmount is
// what makes the lock teardown necessary rather than optional, a proposal
// holds anchors and replacements copied out of note bodies, so leaving this
// screen must not be what clears it and locking the vault must
// (`clearAgentForLock`, wired in task 14).
//
// **What this file owns is the surface**: the text field, the Send and Stop
// controls, and the reading of the store. Every refusal, every scope
// arithmetic and the excluded-folder clamp are host-side and none of them is
// computed here, the rule `design-notes/ai/0462` states, inherited through
// the shared bindings.
//
// The scope is the vault by folder-less default at this stage: task 11 adds the
// approval and expansion surface, and task 12 the review screen. Until those
// land a finished run's proposal is reported and not applied, which is the
// honest intermediate state rather than a silent write.

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@myne/i18n";

import { providerLabelOf } from "@myne/copy";
import { normalizeProviderError, providerErrorKey } from "@myne/engine-error";
import type { ProviderErrorCause } from "@myne/engine-error";
import { RunCostLine } from "@myne/run-cost-line";
import { readEphemeralFile, type EphemeralReading } from "@myne/ephemeral-attachment";
import { MAX_RUN_ATTACHMENTS } from "@myne/attachment-picker-dialog";
import {
  beginRun,
  currentRunEpoch,
  failRun,
  openRun,
  clearAgent,
  reportRunProgress,
  resumeRun,
  settleStep,
  useAgent,
  getAgent,
  setProbeVerdict,
} from "@myne/agent-store";
import { grantForScopeRequest, scopeKey } from "@myne/agent-protocol";
import type { GrantPreview, ProbeVerdict, ScopeGrant } from "@myne/agent-protocol";
import { lineDiff } from "@myne/dialect";
import { undoResultText, useUndoLastRun } from "@myne/undo-last-run";

import {
  agentApproveScope,
  agentCancel,
  agentCapability,
  agentLastRun,
  agentPreviewGrant,
  agentStart,
  agentUndo,
} from "../../lib/agent-run";
import type { MentionTarget } from "@myne/note-mentions";
import { linkifyMentions } from "@myne/note-mentions";
import { chatsList, chatsRead } from "../../lib/chats";
import {
  flushPendingTranscript,
  isChatHistoryLagging,
  newestConversation,
  newTurnId,
  parseTranscript,
  stageTranscript,
  subscribeChatHistoryHealth,
  toHistorySeed,
  type AgentSummaryJson,
  type ChatTurnJson,
} from "../../lib/chatHistory";
import { AiHistorySheet } from "./AiHistorySheet";
import { MemorySheet } from "./MemorySheet";
import { usePrefs } from "../../lib/use-prefs";
// This client's own nonce, passed into the shared undo hook below.
import { bumpPrefsNonce } from "../../lib/prefsNonce";
import { Button } from "../../components/Button";
import { renderMentionSegments } from "../../components/MentionText";
import { MarkdownBlocks } from "../../components/MarkdownView";
import { Icon } from "../../components/Icon";
import { SCREEN_TOP, ScreenScroll } from "../../components/layout";
import { isRegularSizeClass, useSizeClass } from "../../formfactor/SizeClassContext";
import { Spinner } from "../../components/feedback";
import { SQUARE_ICON_BUTTON, SQUARE_ICON_BUTTON_SM } from "../../components/iconButton";
import { Sheet } from "../../components/misc";
import { AiReviewFlow, DiffLineView } from "./AiReviewFlow";
import { AiScopeSheet, type ProviderArm } from "./AiScopeSheet";

/** A settled turn's frozen proposal, as the transcript carries it. */
type FrozenProposal = NonNullable<AgentSummaryJson["proposal"]>;

/** The proposal a turn carries, or null when it has nothing to show. Kept out
 *  of the render body so the non-null narrowing survives to the click handler. */
function proposalOf(s: AgentSummaryJson | undefined): FrozenProposal | null {
  if (s?.proposal === undefined) return null;
  return s.proposal.edits.length > 0 || s.proposal.newNotes.length > 0
    ? s.proposal
    : null;
}

const DEVICE_CHIPS_STYLE: CSSProperties = {
  flex: "none",
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--space-1)",
  padding: "var(--space-2) var(--space-3) 0",
  fontSize: "var(--text-xs)",
  color: "var(--fg-2)",
};

/** The composer's padding, inset only where no TabBar pays it. */
function composerBar(isRegular: boolean): CSSProperties {
  return isRegular
    ? { ...COMPOSER_BAR, paddingBottom: "calc(var(--space-2) + env(safe-area-inset-bottom, 0px))" }
    : COMPOSER_BAR;
}

/** The page header: the sidebar door, the title, and the actions. */
const HEADER: CSSProperties = {
  flex: "none",
  display: "flex",
  alignItems: "center",
  gap: "var(--space-1)",
  paddingTop: SCREEN_TOP,
  paddingInline: "var(--space-2)",
  paddingBottom: "var(--space-2)",
};

const HEADER_TITLE: CSSProperties = {
  margin: "0 0 0 var(--space-2)",
  fontSize: "var(--text-xl)",
  fontWeight: "var(--weight-bold)",
  letterSpacing: "-0.02em",
  color: "var(--fg-display)",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const HEADER_ICON: CSSProperties = SQUARE_ICON_BUTTON;

const COMPOSER_BAR: CSSProperties = {
  flex: "none",
  display: "flex",
  alignItems: "center",
  gap: "var(--space-1)",
  // No bottom inset on a phone: the TabBar under this bar pays it already.
  padding: "var(--space-1) var(--space-2)",
  borderTop: "1px solid var(--line-1)",
  background: "var(--bg-1)",
};

const INPUT: CSSProperties = {
  flex: 1,
  minWidth: 0,
  resize: "none",
  // Single-line height matches the Send button's 52 (`Button` primary
  // geometry) so the pair reads as one bar: border-box keeps padding and
  // the hairline inside the 52 whatever the theme sets them to.
  boxSizing: "border-box",
  // **One line, exactly**: 16pt type on the 1.5 leading is a 24pt line box, and 8pt
  // above and below lands the field on 40 — the height of the icons beside it.
  minHeight: 40,
  height: 40,
  // **Five lines, and then it scrolls** (myne-md/myne#848), the same rule as the
  // desktop composer. Written as `5 × leading × 1em` rather than as a px ceiling
  // because the leading here is the `--leading-normal` token (1.5), not the
  // desktop's literal 1.4, a number copied across would be five lines on one
  // client and four and a half on the other, and nothing would say so.
  maxHeight: "calc(5 * var(--leading-normal) * 1em)",
  padding: "var(--space-2) var(--space-3)",
  border: "1px solid var(--line-2)",
  borderRadius: "var(--radius-1)",
  background: "var(--bg-2)",
  color: "var(--fg-1)",
  fontFamily: "var(--font-sans)",
  // **16, never `--text-base`.** An inline style outranks the stylesheet's
  // `max(16px, 1em)` floor, so at 14 this field was the one place typing zoomed
  // the page and left it magnified (owner, 2026-12-04).
  fontSize: "var(--text-md)",
  lineHeight: "var(--leading-normal)",
};

const BODY_TEXT: CSSProperties = {
  margin: "var(--space-2) 0 0",
  fontSize: "var(--text-base)",
  lineHeight: "var(--leading-normal)",
  color: "var(--fg-1)",
};

const MUTED: CSSProperties = {
  ...BODY_TEXT,
  color: "var(--fg-3)",
};

/** A compact icon affordance on a settled turn's header row. Sized to the
 *  platform touch minimum (44px), not the icon's 14px box: at 28px it was the
 *  smallest interactive control on the screen. */
const TURN_ICON_BUTTON: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: "var(--m-touch)",
  height: "var(--m-touch)",
  padding: 0,
  border: 0,
  borderRadius: "var(--radius-1)",
  background: "transparent",
  color: "var(--fg-3)",
  cursor: "pointer",
};

/** A sheet's own header: title left, dismiss right. */
const SHEET_HEADER: CSSProperties = {
  flex: "none",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--space-2)",
  paddingBottom: "var(--space-2)",
};

const SHEET_TITLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-lg)",
  fontWeight: "var(--weight-semibold)",
  color: "var(--fg-1)",
};

/** A small muted caption above a diff block. */
const CAPTION: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

/**
 * The scope strip: ONE line by default, expandable to the full disclosure.
 *
 * Owner, 2026-12-05: "bu 3 yazının orda olması çok gereksiz bir yer kaplıyor,
 * buna daha mantıklı bi çözüm bulalım". Three stacked sentences above the
 * composer cost ~45pt on a phone, permanently, for facts a user reads once. The
 * compact line keeps every fact that matters BEFORE a send — how many notes, how
 * many are excluded, and that they leave this device for a named third party —
 * and the ⓘ expands to the exact sentences the disclosure is written in (the
 * egress wording is load bearing, so it is never reworded, only folded away).
 */
const SCOPE_STRIP: CSSProperties = {
  flex: "none",
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  padding: "var(--space-1) var(--space-3)",
  borderTop: "1px solid var(--line-1)",
  background: "var(--bg-2)",
  fontSize: "var(--text-sm)",
  lineHeight: "var(--leading-normal)",
  color: "var(--fg-2)",
};

/** The expanded body: the three original sentences, one per line, inside the
 *  strip's own chrome (it does NOT paint its own padding — the strip does, so the
 *  background is continuous in both states). */
const SCOPE_DETAIL: CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
};

const SCOPE_TOGGLE: CSSProperties = { // geometry only; paint, hover and press are `.myne-btn`'s
  flex: "none",
  color: "var(--fg-3)",
  padding: 0,
  width: 28,
  height: 28,
  minHeight: 28, // the strip's corner glyph, not a target: the button floor is 48
};

const COST: CSSProperties = {
  display: "block",
  marginTop: "var(--space-1)",
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

// Slim icon toolbar above the composer: history, memory, new chat. It used
// to be a text-button row at the top of the screen, far from where it acts.
// Chat bubbles, the desktop language: user right on bg-2, assistant left on
// paper-2. Plain full-width paragraphs made who-said-what hard to scan.
const BUBBLE_BASE: CSSProperties = {
  maxWidth: "92%",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-2)",
  padding: "var(--space-2) var(--space-3)",
};

const BUBBLE_USER: CSSProperties = {
  ...BUBBLE_BASE,
  alignSelf: "flex-end",
  background: "var(--bg-2)",
};

const BUBBLE_ASSISTANT: CSSProperties = {
  ...BUBBLE_BASE,
  alignSelf: "flex-start",
  background: "var(--paper-2)",
};

export function AiChatFlow({
  /** The scope every message runs under: the open note, or `null` when there
   *  is none. NOT a vault-wide fallback, because the host REFUSES one. See
   *  `defaultGrantFor` in `@myne/agent-protocol` for why. */
  grant,
  titleOf,
  bodyOf,
  onNotesWritten,
  mentionTargets,
  onOpenNote,
}: {
  grant: ScopeGrant | null;
  /** Resolve a note's title, for the review list. The proposal carries ids. */
  titleOf: (noteId: string) => string | null;
  /** Read a note's current body, for the review's diff. */
  bodyOf: (noteId: string) => string | null;
  onNotesWritten?: (noteIds: string[]) => void;
  /** Strings that name a note, longest first, from the shared matcher. Passed
   *  in rather than derived here, so the flow keeps no second copy of the note
   *  table (the same rule `titleOf`/`bodyOf` above follow). */
  mentionTargets?: readonly MentionTarget[];
  /** Open a note a turn named. The screen owns this; the flow only reports. */
  onOpenNote?: (noteId: string) => void;
}) {
  const { t } = useTranslation();
  const agent = useAgent();
  // **A model's answer is markdown, and this client now renders it as such**
  // (owner report, 2026-12-07: the transcript printed `**Health Routines**`
  // and backticks literally, so the rich half of every answer read as noise).
  // The parser and the block renderers are the reading mode's own, reached
  // through `MarkdownBlocks`; what this flow adds is only the note mentions the
  // plain-text turn used to own, threaded in as an inline text transform so a
  // name in bold prose is still one tap away.
  const linkifyMentionsIn = useCallback(
    (text: string) =>
      renderMentionSegments(
        linkifyMentions(text, mentionTargets ?? []),
        onOpenNote,
      ),
    [mentionTargets, onOpenNote],
  );
  const openWikilink = useCallback(
    (target: string) => {
      const wanted = target.trim().toLowerCase();
      const hit = mentionTargets?.find(
        (m) => m.text.trim().toLowerCase() === wanted,
      );
      if (hit !== undefined) onOpenNote?.(hit.noteUuid);
    },
    [mentionTargets, onOpenNote],
  );
  // The last-run undo lives here rather than in a strip under the composer
  // (myne-md/myne#741): one mount for the screen, with the offer and the report
  // matched onto settled turns by `runId`.
  const undo = useUndoLastRun({
    agentLastRun,
    agentUndo,
    // **This client's own nonce module**, not the desktop one the hook used to
    // import: see `UndoBindings::bumpPrefsNonce`.
    bumpPrefsNonce,
    ...(onNotesWritten === undefined
      ? {}
      : { onReverted: (ids: readonly string[]) => onNotesWritten([...ids]) }),
  });
  // The settled turn whose frozen proposal the diff sheet shows, and the run
  // whose revert is awaiting confirmation.
  const [diffProposal, setDiffProposal] = useState<FrozenProposal | null>(null);
  const [revertConfirmRunId, setRevertConfirmRunId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  /** Read for this message and never stored: a receipt photographed on the way
   *  into a question. `{ name, text }` is the payload an imported document
   *  contributes, so the run cannot tell the two apart. */
  const [deviceDocs, setDeviceDocs] = useState<(EphemeralReading & { id: string })[]>([]);
  const [readingDevice, setReadingDevice] = useState(false);
  /** Why the last pickup produced nothing. A caption above the composer, which
   *  is where the chips that would have appeared are. */
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const deviceInput = useRef<HTMLInputElement | null>(null);
  // The task the run in flight was started with, so the surface can show what
  // was asked while the answer is still coming. Not in the store: the store is
  // the RUN's state and this is the composer's memory of its own send.
  const [asked, setAsked] = useState<string | null>(null);
  const { prefs } = usePrefs();
  // What the scope the user is about to send actually covers, resolved by the
  // host. `null` when the call has not landed or failed.
  const [preview, setPreview] = useState<GrantPreview | null>(null);
  // The scope the model has asked to widen into, previewed the same way.
  const [expansion, setExpansion] = useState<GrantPreview | null>(null);
  // In flight only. The VERDICT is session state and lives in the run store, so
  // a remount does not pay for it twice and the lock teardown drops it.
  const [probing, setProbing] = useState(false);
  // The persisted conversation layer (myne-md/myne#675). `activeId` is the
  // conversation new turns append to (`null` = the next send creates);
  // `openTurns` is its transcript for display. Both are component state by
  // the same rule that keeps turns out of a module store on this client
  // (myne-md/myne#617), and the CONTINUATION behind them is derived, not
  // stored: mount opens the most-recently-updated conversation (the desktop
  // Task 8 definition), so there is no pointer state to sync, lose, or
  // disagree about.
  const [activeId, setActiveId] = useState<string | null>(null);
  const [openTurns, setOpenTurns] = useState<ChatTurnJson[]>([]);
  const { sizeClass } = useSizeClass();
  const isRegular = isRegularSizeClass(sizeClass);
  const [sheetOpen, setSheetOpen] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  /** The transcript's scroller, so opening or switching a conversation can land
   *  on the newest turn instead of the oldest. */
  const scrollRef = useRef<HTMLDivElement>(null);
  /** The run whose answer is already a transcript turn: not drawn twice. */
  const [persistedRunId, setPersistedRunId] = useState<string | null>(null);
  /** The question whose run stopped at the scope sheet. It is not persisted
   *  until the approved leg settles: the same run continues, so writing the
   *  pair now would mark it drawn and swallow the answer it was allowed to
   *  fetch. */
  const scopePauseTaskRef = useRef<string | null>(null);
  const [memorySheetOpen, setMemorySheetOpen] = useState(false);
  // The scope strip is the compact line by default (see SCOPE_STRIP); this is
  // the one bit of state that opens the full disclosure over it.
  const [scopeOpen, setScopeOpen] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  // Persist health (myne-md/myne#675 review): a failed flush keeps the write
  // staged and raises this until a flush lands, so "shown but unsaved" never
  // looks exactly like saved.
  const [historyLagging, setHistoryLagging] = useState(isChatHistoryLagging());
  useEffect(
    () => subscribeChatHistoryHealth(() => setHistoryLagging(isChatHistoryLagging())),
    [],
  );

  // Continue-last, derived: mount lists the roster and opens the newest
  // conversation, so a returning user lands where they left off with no
  // stored pointer. A vault with no readable conversation is a fresh tab,
  // not an error surface. A send that settles inside the fetch window wins
  // over the hydrate (the desktop `hydrateActiveConversation` guards, same
  // rule): the functional updates below keep user-typed turns and their
  // binding over the fetched ones.
  useEffect(() => {
    let live = true;
    void chatsList()
      .then((rows) => {
        if (!live) return;
        const newest = newestConversation(rows);
        if (newest === null) return;
        return chatsRead(newest.id)
          .then((payload) => {
            if (!live) return;
            const turns = parseTranscript(payload);
            // A file that decrypts but does not parse is an unreadable
            // store, not an empty one: surface it like the explicit-open
            // arm does rather than rendering a fresh tab.
            if (turns === null) {
              if (live) setHistoryError(true);
              return;
            }
            setOpenTurns((cur) => (cur.length > 0 ? cur : turns));
            setActiveId((cur) => (cur ?? newest.id));
          })
          .catch(() => {
            if (live) setHistoryError(true);
          });
      })
      .catch(() => {
        if (live) setHistoryError(true);
      });
    return () => {
      live = false;
    };
  }, []);
  // **A chat opens at its LAST message** (owner, 2026-12-05: "ai chat en tepeden
  // açılıyor, chat değiştirince mobilde burda son mesaja kaymış olmalı"). The
  // transcript is a scroller of turns in reading order, so its natural position is
  // the top — the oldest turn of a conversation the user has already read. Two
  // triggers, and they are different questions:
  //
  //   * the conversation CHANGED (opened, switched, or cleared) — always land at
  //     the bottom, because there is no position worth keeping;
  //   * a turn was APPENDED — land at the bottom only if the user was already
  //     near it. Scrolling on every append would yank a reader out of the middle
  //     of a long answer the moment the run wrote its next line.
  //
  // `scrollHeight` after paint, not `scrollIntoView` on a marker: the transcript
  // also grows from the run's own progress rows, and a marker node would have to
  // be re-queried on each of those.
  const lastCountRef = useRef<number>(openTurns.length);
  const lastChatRef = useRef<string | null>(activeId);
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const chatChanged = lastChatRef.current !== activeId;
    const grew = openTurns.length > lastCountRef.current;
    lastChatRef.current = activeId;
    lastCountRef.current = openTurns.length;
    if (!chatChanged && !grew) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (grew && !chatChanged && !nearBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [activeId, openTurns.length]);

  // **The arm is read from the prefs, not probed.** A probe is a third-party
  // request (TB13), and this line renders before the user has asked for
  // anything, so probing here would make opening a tab an act of egress.
  const provider = prefs.ai_provider;
  const arm: ProviderArm =
    provider === null || provider === "" ? "none" : "remote";
  const providerName = provider === null ? undefined : (providerLabelOf(provider) ?? provider);

  // **The disclosure BEFORE the first tool call.** The host resolves the grant
  // with the same code the run will use, so the number on screen is the number
  // the run will honour: computing it here would leave out the excluded-folder
  // clamp and would add rather than union, and the user would be approving
  // against a figure wrong in two directions.
  //
  // A preview, never a reservation: the set is resolved again when the run
  // starts, and the frozen set is that one.
  useEffect(() => {
    let live = true;
    setPreview(null);
    // Nothing to preview, and nothing to ask the host about. Skipping is not an
    // optimisation: the host REFUSES a root grant, so the call would spend a
    // round-trip to be told what this branch already knows.
    if (grant === null) return;
    void agentPreviewGrant(grant)
      .then((p) => {
        if (live) setPreview(p);
      })
      .catch(() => {
        // Left null. The strip renders "could not be checked" rather than a
        // zero, because a zero is a claim and this is the absence of one.
        if (live) setPreview(null);
      });
    return () => {
      live = false;
    };
    // **Keyed on a STABLE string, not on the grant's fields.** `grant.value` is
    // a fresh array for the `notes` case, so every parent render re-fired this
    // effect: another `agent_preview_grant` round-trip, and the scope figure
    // blanking to "could not be checked" in between.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey(grant)]);

  // The expansion's numbers, fetched against the RUN so the total is the run's
  // new total rather than the folder's own size.
  const awaiting = agent.end?.kind === "awaitingScope" ? agent.end : null;
  const runId = agent.view?.runId ?? null;
  useEffect(() => {
    if (awaiting === null || runId === null) {
      setExpansion(null);
      return;
    }
    let live = true;
    void agentPreviewGrant(grantForScopeRequest(awaiting.request), runId)
      .then((p) => {
        if (live) setExpansion(p);
      })
      .catch(() => {
        if (live) setExpansion(null);
      });
    return () => {
      live = false;
    };
    // Keyed on the grant the request maps to rather than on the request object,
    // which is rebuilt on every render (myne#82).
  }, [awaiting === null ? "" : scopeKey(grantForScopeRequest(awaiting.request)), runId]);

  /** The refusals that mean "this device is not configured to send", as opposed
 *  to "this model cannot hold the edit format".
 *
 *  Exactly the arms of `authorize_remote` plus the missing-model one, which is
 *  the same class from the user's side: something to change in settings, on a
 *  screen that exists, rather than a property of the backend. Anything else the
 *  probe can fail with is a transport or provider fault and belongs to the
 *  `failed` verdict. */
const GATE_REFUSALS: ReadonlySet<ProviderErrorCause> = new Set([
  "feature_off",
  "consent_missing",
  "no_credential",
  "not_ready",
  "barred",
]);

/** Whether the configured backend can hold the anchored edit format.
   *
   * **Fails CLOSED, and asks at most once per session.** The desktop twin's
   * module note carries the full argument for why the verdict lives in the run
   * store rather than in component state; the reason this client needs the gate
   * at all is narrower and was a real defect: without it agent mode was offered
   * on every backend, which is exactly the myne-md/myne#529 shape
   * `core/src/plugins/agent/edit.rs` and `probe.rs` BOTH name as the reason the
   * anchored format may refuse a near-miss rather than fuzzy-match it. Two
   * module docs were false on this client and every check was green.
   *
   * **On SEND, never on render.** A probe is a third-party request (TB13), so
   * firing it when the tab opens would make opening a tab an act of egress. The
   * user asking for a run is the consent this call rides on.
   *
   * Read through the store rather than this render's snapshot: a remount, or
   * the tab being reopened, may have paid for the answer already, and on a
   * remote provider re-probing costs `threshold.attempts` requests. */
  const ensureCapability = useCallback(async (): Promise<ProbeVerdict | null> => {
    // **"No model chosen" is its own answer, and it is worth saying before the
    // probe.** A provider with no model is a device that cannot send at all, and
    // the probe's generic failure sentence ("check that your model or provider is
    // reachable") sent the owner looking for a network fault when the fix was one
    // row in Settings (2026-12-05: "ben aslında model seçmemişim, daha mantıklı
    // bir açıklama olmalı"). Checking here also means no request leaves the
    // device to discover something the prefs already say.
    if (arm === "remote" && prefs.ai_provider_model === null) {
      failRun(t("agent.composer.noModel", { provider: providerName ?? "" }));
      return null;
    }
    const known = getAgent().probeVerdict;
    if (typeof known === "object" && known !== null) return known;
    setProbing(true);
    try {
      const v = await agentCapability();
      setProbeVerdict(v);
      return v;
    } catch (e) {
      // **A GATE refusal is not a failed probe, and collapsing the two is the
      // defect this arm exists to stop.** The probe reaches the provider, so it
      // passes through `authorize_remote` first: on a device that inherited the
      // provider and the key but has not consented LOCALLY, the probe is the
      // thing that gets refused, and reporting that as "we could not check your
      // model" names no fix while the fix is one tap away. It also undoes the
      // separation the error taxonomy was built for, where a missing key and a
      // missing consent are deliberately never merged.
      //
      // So a refusal the taxonomy recognizes is surfaced with ITS OWN message
      // and leaves the verdict UNASKED, which is what lets the user fix the
      // configuration and send again. Only an unclassifiable failure sets
      // `failed`, and that one fails closed: an unanswerable probe is not
      // evidence that the backend CAN hold the format.
      const cause = normalizeProviderError(e);
      if (GATE_REFUSALS.has(cause)) {
        failRun(t(providerErrorKey(cause)));
        return null;
      }
      setProbeVerdict("failed");
      return null;
    } finally {
      setProbing(false);
    }
    // The prefs and the provider name are read INSIDE, so they are deps: a user
    // who picks a model while the chat is open must not have the old
    // "no model" refusal replayed from a stale closure.
  }, [t, arm, providerName, prefs.ai_provider_model]);

  /** The settled run as a transcript turn: empty text with the summary and
   *  counts on `agentSummary` (the desktop turn shape), the proposal frozen
   *  to plain data so later mutations of the live run cannot rewrite history
   *  (the Task 9 discipline, mirrored here rather than imported: the chat
   *  store is not a `@myne/*` alias). */
  function assistantTurnFromAgent(): ChatTurnJson {
    const a = getAgent();
    return {
      id: newTurnId(),
      kind: "agent",
      role: "assistant",
      text: "",
      agentSummary: {
        runId: a.view?.runId ?? "",
        summary: a.proposal.summary,
        edits: a.proposal.edits.length,
        newNotes: a.proposal.newNotes.length,
        notesRead: a.notesRead,
        iterations: a.iterations,
        charsOffDevice: a.charsOffDevice,
        // The turn-end memory marker (myne-md/myne#697): the count comes
        // from the host store, never from a model claim.
        memoryUpdated: a.memoryUpdated ?? 0,
        end: a.end?.kind ?? "finished",
      proposal: JSON.parse(
        JSON.stringify({ edits: a.proposal.edits, newNotes: a.proposal.newNotes }),
      ) as {
        edits: { noteId: string; anchor: string; replacement: string }[];
        newNotes: { title: string; body: string; folder: string | null }[];
      },
      },
    };
  }

  /** Append a settled pair to the open transcript and persist it (create on
   *  first write). The whole transcript is the write unit: appends are
   *  state writes, not deltas, so the display update and the staged payload
   *  are built from the same array. */
  async function persistPair(pair: [ChatTurnJson, ChatTurnJson]): Promise<void> {
    // The live bubbles stand down as the transcript takes over; see
    // `persistedRunId`.
    setPersistedRunId(getAgent().view?.runId ?? null);
    const next = [...openTurns, ...pair];
    setOpenTurns(next);
    stageTranscript(activeId, next);
    const id = await flushPendingTranscript();
    // A null activeId that now has an id means the create landed: bind it so
    // the next send appends. Any other outcome keeps the current binding:
    // a failed append stays staged for the next flush rather than rebinding.
    if (activeId === null && id !== null) setActiveId(id);
  }

  /** Read picked or shot files WITHOUT importing them. The host extracts on
   *  this device, so no attachment exists afterwards; only the reading is sent. */
  const readDeviceFiles = useCallback(
    async (files: File[]) => {
      if (readingDevice) return;
      if (files.length === 0) return;
      setDeviceError(null);
      const room = MAX_RUN_ATTACHMENTS - deviceDocs.length;
      if (room <= 0) {
        setDeviceError(t("agent.attachments.cap", { count: MAX_RUN_ATTACHMENTS }));
        if (deviceInput.current !== null) deviceInput.current.value = "";
        return;
      }
      const batch = files.slice(0, room);
      setReadingDevice(true);
      try {
        const readings: EphemeralReading[] = [];
        for (const file of batch) {
          let reading: EphemeralReading;
          try {
            reading = await readEphemeralFile(file);
          } catch {
            setDeviceError(t("agent.attachments.deviceFailed"));
            continue;
          }
          if (reading.status !== "ok" || reading.text.trim() === "") {
            setDeviceError(
              reading.status === "unsupported"
                ? t("agent.attachments.deviceUnsupported", { name: reading.name })
                : t("agent.attachments.noText", { name: reading.name }),
            );
            continue;
          }
          readings.push(reading);
        }
        if (readings.length > 0)
          setDeviceDocs((rows) =>
            [
              ...rows,
              ...readings.map((reading) => ({ ...reading, id: crypto.randomUUID() })),
            ].slice(0, MAX_RUN_ATTACHMENTS),
          );
      } finally {
        setReadingDevice(false);
        // Or picking the same file twice fires no `change` event.
        if (deviceInput.current !== null) deviceInput.current.value = "";
      }
    },
    [t, deviceDocs, readingDevice],
  );

  const send = useCallback(async () => {
    const task = draft.trim();
    if (task.length === 0 || agent.running || grant === null || readingDevice) return;
    // The ref, not the state: a second tap lands before a re-render, so the
    // state alone would let both calls through.
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
    if (task.length === 0 || agent.running || grant === null || readingDevice) return;
    const verdict = await ensureCapability();
    // **The draft is cleared AFTER the gate, not before.** The refusal is
    // rendered by the notice below, and a user who switches provider and sends
    // again must not have to retype what they wrote.
    if (verdict === null || !verdict.passed) return;
    setDraft("");
    setAsked(task);
    // **`null`, deliberately** (myne-md/myne#848). The shared run store records
    // which conversation a run belongs to so a settle can land in the right one
    // after the user navigates away; this flow does not bind a conversation at
    // send time (mobile's transcript is its own module, not the shared
    // `chatStore`), and `null` is the documented value for "there is no
    // conversation to bind". It is NOT the same as an empty string: the store's
    // settle path reads it to decide whether to fall back to the live transcript,
    // which is exactly what this client wants.
    beginRun(null);
    // The chips go with the message that carried them: a reading that stayed on
    // screen after its run started would read as still waiting to be sent.
    setDeviceDocs([]);
    setDeviceError(null);
    // Captured BEFORE the await, which is the whole contract of the epoch: a
    // reply that lands after the user locked the vault, switched vault or
    // started another run must be dropped rather than repopulate the store.
    const epoch = currentRunEpoch();
    try {
      const result = await agentStart(
        task,
        grant,
        // The interface language, which the host cannot read for itself: the
        // choice lives in this side's storage rather than in `vault.prefs`
        // (myne-md/myne#618). Required rather than optional so a call site
        // cannot quietly omit it and put the model back on English answers.
        i18n.language ?? null,
        // The open conversation, when there is one: prior turns seed the run
        // the way the desktop's `visibleHistory` seeds its own. Empty when no
        // conversation is open (a run with no prior turns to refer to).
        toHistorySeed(openTurns),
        // **No settings offered, because this client renders no setting row**
        // (myne-md/myne#850). Mobile's review flow has no settings surface yet,
        // so offering the catalogue would let the model propose a change this
        // screen cannot show, approve or undo, and the host would accept it into
        // a proposal with no route to review it. `[]` is the value the parameter
        // documents for exactly that case: the host refuses every `set_setting`
        // with "that setting is not one you were offered in this session", which
        // keeps the verb inert rather than half-wired. The day a setting row
        // lands in `AiReviewFlow`, this becomes `offeredSettingIds()`.
        [],
        // **The device lane** (myne-md/myne#913, #1052): files read on this phone
        // and never imported, so a photographed receipt can be ASKED about
        // without becoming a blob, a catalog row and a sync entry. Already text,
        // so there is no vault read here and nothing to await.
        deviceDocs.map((doc) => ({ name: doc.name, text: doc.text })),
        // The run becomes addressable here, long before the promise resolves.
        // Without it Stop has no id for the whole first leg.
        (view) => void openRun(view, epoch),
        // The live half of the cost disclosure. `agentStart` returns only when
        // the loop has STOPPED, so its reply is disclosure after the fact, and
        // a run cancelled: or killed with the foreground, which on a phone is
        // the ordinary case rather than the exotic one: would otherwise
        // disclose nothing at all while having paid for every round-trip.
        (progress) => void reportRunProgress(progress, epoch),
      );
      // `settleStep` returns false when the epoch moved: the chat was left, a
      // new conversation started, or the vault locked. Its result must not reach
      // THIS transcript, which is no longer the one on screen.
      if (!settleStep(result, epoch)) return;
      // A run that stopped to ask for scope has not answered yet: the same run
      // continues after approval. Persisting here would mark it as already
      // drawn (`persistedRunId`), and the approved leg's answer would never
      // reach the transcript. Hold the question until that leg settles.
      if (result.end.kind === "awaitingScope") {
        scopePauseTaskRef.current = task;
      } else {
        // Persist the settled pair (myne-md/myne#675): the user turn plus the
        // assistant turn as the transcript will show them. Staged then flushed
        // in the same tick, so a backgrounding between staging and writing
        // still reaches the vault through `flushChatHistoryNow`: a run lost
        // to the pocket keeps its settled turns. The question moves into the
        // transcript with the pair, so `asked` clears rather than echoing it
        // twice.
        await persistPair([
          { id: newTurnId(), kind: "text", role: "user", text: task },
          assistantTurnFromAgent(),
        ]);
        setAsked(null);
      }
    } catch (e) {
      // A New chat, a vault lock or a deletion bumped the epoch while this send
      // was in flight: the refusal belongs to a conversation that is gone.
      if (epoch !== currentRunEpoch()) return;
      // **The cause, named, rather than one sentence for everything.** The gate
      // refuses in four distinct ways and the network fails in several more,
      // and each has a different fix in a different place. Collapsed, the user
      // reads "that did not work" and has nowhere to go.
      //
      // Two of the four are deliberately never merged: `no_credential` means
      // there is nothing to send, `consent_missing` means you have not agreed
      // to send it. They were ONE Rust variant until this issue, which is how a
      // user who had never seen the consent screen was told "this kind of
      // request never goes to a provider".
      //
      // Nothing about the task is in the message. The task is the user's own
      // words, and the taxonomy is content-free by construction: a variant tag,
      // never a prompt, a note body or a provider's response.
      const sentence = t(providerErrorKey(normalizeProviderError(e)));
      failRun(sentence);
      // A failed send is a turn too (the desktop error-turn discipline): the
      // question and the refusal persist together, so history shows what was
      // asked and why nothing came back.
      await persistPair([
        { id: newTurnId(), kind: "text", role: "user", text: task },
        { id: newTurnId(), kind: "agent", role: "assistant", text: sentence, error: true },
      ]);
      setAsked(null);
    }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [draft, agent.running, grant, t, ensureCapability, openTurns, activeId, readingDevice, deviceDocs]);

  const stop = useCallback(() => {
    // The id may genuinely be null: the window between `beginRun()` and the
    // host's first message is real, and a start that failed outright never has
    // a view at all.
    if (agent.view !== null) void agentCancel(agent.view.runId);
  }, [agent.view]);

  // The summary is on the PROPOSAL, not on the end. `LoopEnd` says why the loop
  // stopped; `Proposal.summary` is the model's own words, which in one mode is
  // the answer to a question. Gated on the run having finished so a summary
  // from a previous message is not shown under the next one still running.
  const answered = agent.end !== null && !agent.running;
  /** Whether the LIVE run's answer still belongs on screen, or the transcript
   *  holds it already. */
  const liveAnswer = agent.view === null || agent.view.runId !== persistedRunId;
  const summary = answered && liveAnswer ? agent.proposal.summary.trim() : "";

  // A run with something to review. `awaitingScope` is deliberately excluded:
  // a run that stopped to ask has not finished making its proposal, and opening
  // a review over the scope sheet would show a verdict on work in progress
  // while burying the question the run is waiting on.
  /** Before the first probe there is no verdict, so the send is offered and the
   *  check happens on Send. After one, it gates. */
  const probeVerdict = agent.probeVerdict;
  const refused =
    probeVerdict === "failed" ||
    (typeof probeVerdict === "object" && probeVerdict !== null && !probeVerdict.passed);

  const reviewable =
    answered &&
    agent.end?.kind !== "awaitingScope" &&
    (agent.proposal.edits.length > 0 || agent.proposal.newNotes.length > 0);

  // The host record's offer must stay reachable even when no open turn hosts it
  // (New chat, a switched conversation), because the record is host-side and
  // outlives the review screen. The turn icon is the primary surface; this
  // drives the fallback in the toolbar.
  const undoRunId = undo.run?.runId ?? null;
  const undoHosted =
    undoRunId !== null &&
    openTurns.some((turn) => turn.agentSummary?.runId === undoRunId);

  return (
    <>
      {/* The page title, and the way into the conversations. */}
      <div style={HEADER}>
        <Button
          variant="ghost"
          full={false}
          data-testid="ai.sidebar-open"
          aria-label={t("agent.sidebarLabel")}
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          onClick={() => setSheetOpen(true)}
          data-quiet="true"
          style={HEADER_ICON}
        >
          <Icon name="menu" size={22} />
        </Button>
        <h1 style={HEADER_TITLE} data-testid="ai.title">
          {t("agent.title")}
        </h1>
        <span style={{ flex: "1 1 auto" }} />
        <Button
          variant="ghost"
          full={false}
          data-testid="ai.memory-button"
          aria-label={t("editor.chrome.rightPanel.aiChat.memory")}
          onClick={() => setMemorySheetOpen(true)}
          data-quiet="true"
          style={HEADER_ICON}
        >
          <Icon name="brain" size={22} />
        </Button>
        {undoRunId !== null && !undoHosted ? (
          <Button
            variant="ghost"
            full={false}
            data-testid="ai.revert-fallback"
            aria-label={t("editor.chrome.rightPanel.aiChat.revertRun")}
            onClick={() => setRevertConfirmRunId(undoRunId)}
            data-quiet="true"
            style={HEADER_ICON}
          >
            <Icon name="rotate-ccw" size={22} />
          </Button>
        ) : null}
      </div>

      <ScreenScroll ref={scrollRef}>
        <div
          data-testid="ai.chat"
          style={{
            // No `SCREEN_TOP` here: the HEADER above owns the one status-bar
            // clearance for this page, and repeating it put the first message a
            // whole inset below the header on a notched device.
            padding: "var(--space-3)",
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2)",
          }}
        >
          {/* The open conversation's settled turns, read-only and oldest-first.
              The live run below is the present; this is the past. Assistant
              turns show the run's own closing summary (the answer in one
              mode), never the proposal: applying is a live-session flow
              through the review screen, here as on desktop. */}
          {openTurns.map((turn) => {
            const s = turn.agentSummary;
            const proposal = proposalOf(s);
            const runId = s?.runId ?? null;
            const undoRun = undo.run;
            // The revert affordance is only for the host's CURRENT undoable
            // run: an older turn's run has been superseded and a second undo
            // would report `noSuchRun`.
            const canRevert =
              runId !== null && undoRun !== null && runId === undoRun.runId;
            const undoReport =
              runId !== null && undo.report !== null && runId === undo.reportRunId
                ? undo.report
                : null;
            return (
              <div
                key={turn.id}
                data-testid="ai.history-turn"
                data-role={turn.role}
                data-kind={turn.kind}
                style={turn.role === "user" ? BUBBLE_USER : BUBBLE_ASSISTANT}
              >
                {turn.role === "user" ? (
                  // **The user's own words stay plain text**, which is the
                  // desktop's deliberate split: only the model's answer goes
                  // through a renderer that can linkify (`ConversationSurface`
                  // renders a user turn as `pre-wrap` text). A mention the
                  // person just typed is one they already know, and rendering it
                  // as a link would be a second, different surface to keep in
                  // step for no reading gain.
                  <p style={{ ...BODY_TEXT, margin: 0 }}>{turn.text}</p>
                ) : (
                  <>
                    {proposal !== null || canRevert ? (
                      <div
                        style={{
                          display: "flex",
                          gap: "var(--space-1)",
                          justifyContent: "flex-end",
                          marginBottom: "var(--space-1)",
                        }}
                      >
                        {proposal !== null ? (
                          <button
                            type="button"
                            data-testid="ai.turn-diff"
                            aria-label={t("editor.chrome.rightPanel.aiChat.viewDiff")}
                            title={t("editor.chrome.rightPanel.aiChat.viewDiff")}
                            onClick={() => setDiffProposal(proposal)}
                            style={TURN_ICON_BUTTON}
                          >
                            <Icon name="columns-2" size={14} />
                          </button>
                        ) : null}
                        {canRevert && runId !== null ? (
                          <button
                            type="button"
                            data-testid="ai.turn-revert"
                            aria-label={t("editor.chrome.rightPanel.aiChat.revertRun")}
                            title={t("editor.chrome.rightPanel.aiChat.revertRun")}
                            disabled={undo.busy}
                            onClick={() => setRevertConfirmRunId(runId)}
                            style={{
                              ...TURN_ICON_BUTTON,
                              ...(undo.busy
                                ? { opacity: 0.5, cursor: "not-allowed" }
                                : null),
                            }}
                          >
                            <Icon name="rotate-ccw" size={14} />
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    <MarkdownBlocks
                      // The FINISH SUMMARY when the run produced one, because
                      // that is the sentence a reader acts on, and a model that
                      // names a note it just wrote names it there.
                      text={
                        s !== undefined && s.summary.length > 0
                          ? s.summary
                          : turn.text
                      }
                      onOpenWikilink={openWikilink}
                      fontSize={14}
                      linkify={linkifyMentionsIn}
                    />
                    {undoReport !== null ? (
                      <p data-testid="ai.undo-result" style={MUTED}>
                        {undoResultText(undoReport, t)}
                      </p>
                    ) : null}
                  </>
                )}
                {(turn.agentSummary?.memoryUpdated ?? 0) > 0 ? (
                  <p data-testid="ai.memory-updated" style={MUTED}>
                    {t("editor.chrome.rightPanel.aiChat.agentTurn.memoryUpdated", {
                      count: turn.agentSummary?.memoryUpdated ?? 0,
                    })}
                  </p>
                ) : null}
              </div>
            );
          })}
          {historyError ? (
            <p data-testid="ai.history-error" style={MUTED}>
              {t("editor.chrome.rightPanel.aiChat.historyError")}
            </p>
          ) : null}
          {historyLagging ? (
            <p data-testid="ai.persist-warning" style={MUTED}>
              {t("editor.chrome.rightPanel.aiChat.persistWarning")}
            </p>
          ) : null}
          {/* **The empty state, which the tab had none of.** Opening a
              destination and finding a blank area above a text box reads as a
              screen that failed to load, not as one waiting for you. Desktop's
              chat tab has carried this line since it shipped and mobile
              reuses the key rather than inventing a second sentence for the
              same moment.

              Found by the flow scenario: the container rendered with zero
              height, so `ai.chat` was in the DOM and invisible, and no unit
              test can see that because jsdom computes no layout. */}
          {/* Derived from the RUN, not from `asked`. `asked` is component state
              and the answer lives in a module-scope store, so leaving the tab
              and coming back rendered "nothing here yet" above the previous
              answer, with the question it belongs to gone. Suppressed once the
              transcript holds turns: the question lives there now. */}
          {agent.end === null &&
            !agent.running &&
            agent.error === null &&
            agent.iterations === 0 &&
            openTurns.length === 0 && (
              <p data-testid="ai.chat-empty" style={MUTED}>
                {t("editor.chrome.rightPanel.aiChat.empty")}
              </p>
            )}

          {asked !== null && (
            // The user's own words, echoed so the answer below has something to
            // be an answer to.
            <div data-testid="ai.chat-asked" style={BUBBLE_USER}>
              <p style={{ ...BODY_TEXT, margin: 0 }}>{asked}</p>
            </div>
          )}

          {agent.running && (
            <p data-testid="ai.agent-working" style={MUTED}>
              {t("agent.progress.working")}
            </p>
          )}

          {/* The model's own answer. Not `t()`-wrapped: it is model output, not
              copy. In one mode a question is a run like any other, so the
              summary IS the reply the user asked for rather than a caption over
              a diff. Presented as the model's claim: note content can steer
              it. */}
          {summary.length > 0 && (
            <div data-testid="ai.agent-answer" style={BUBBLE_ASSISTANT}>
              <MarkdownBlocks
                text={summary}
                onOpenWikilink={openWikilink}
                fontSize={14}
                linkify={linkifyMentionsIn}
              />
            </div>
          )}

          {agent.error !== null && (
            <p role="alert" data-testid="ai.turn-error" style={MUTED}>
              {agent.error}
            </p>
          )}

          {/* **Rendered while the run is in flight, not only after it.** That is
              the whole of what task 5 added on the desktop side and the reason
              the host reports per round-trip at all: the figure this line
              carries is the compensating control for the remote arm having no
              volume bound, and a control that only appears once the spending
              has stopped is disclosure after the fact. Shown whenever a run has
              begun, so a cancelled run still says what it cost. */}
          {(agent.running || answered || agent.iterations > 0) && (
            <RunCostLine
              testId="ai.run-cost"
              iterations={agent.iterations}
              notesRead={agent.notesRead}
              charsOffDevice={agent.charsOffDevice}
              style={COST}
            />
          )}
        </div>
      </ScreenScroll>

      {/* **The scope and what approving it discloses, on the same screen as the
          button that sends it.** `design-notes/ai/0528`: the run opens with
          its scope and the disclosure figure counts. On a phone "the same
          screen" is the load-bearing half, because a figure one tap away is a
          figure nobody read. */}
      {scopeOpen ? (
        <div data-testid="ai.scope-strip" style={{ ...SCOPE_STRIP, alignItems: "flex-start" }}>
          <div style={SCOPE_DETAIL}>
            <span data-testid="ai.scope-label">
              {t("agent.composer.scopeLabel")}{" "}
              {grant === null
                ? t("agent.composer.scopeNone")
                : preview === null
                  ? t("agent.composer.scopeCountUnavailable")
                  : t("agent.composer.scopeCount", { count: preview.newTotal })}
            </span>
            {/* Stated even at zero: an absent line would have to be read as "no
                exclusions" or as "we did not check", and those are different. */}
            {preview !== null && (
              <span data-testid="ai.scope-excluded">
                {t("agent.scope.excluded", { count: preview.excludedCount })}
              </span>
            )}
            {/* The egress fact, before the first tool call rather than after it. A
                run ships the note-id and title roster of its approved scope before
                it has read anything (docs/threat-model.md TB13, 2026-08-16
                amendment), so "these leave the device" is true from the first
                round-trip and has to be readable before the send, not after. */}
            {arm === "remote" && (
              <span data-testid="ai.scope-egress">
                {t("agent.scope.egressRemote", { provider: providerName ?? "" })}
              </span>
            )}
          </div>
          {/* **The one control, in the same corner in both states** (owner,
              2026-12-05: "bu hide kısmı en alt yerine sağ üstte olmalı"). It used
              to sit under the sentences, so expanding moved the way back down the
              block. Same slot, two glyphs: ⓘ opens, chevron closes. */}
          <Button
            type="button"
            variant="ghost"
            full={false}
            data-quiet="true"
            data-testid="ai.scope-collapse"
            aria-expanded="true"
            aria-label={t("agent.scope.collapse")}
            style={SCOPE_TOGGLE}
            onClick={() => setScopeOpen(false)}
          >
            <Icon name="chevron-up" size={16} />
          </Button>
        </div>
      ) : (
        <div data-testid="ai.scope-strip" style={SCOPE_STRIP}>
          {/* **The same facts, on one line.** `·` between them so the line reads
              as one statement rather than three fields; the counts are the same
              numbers the expanded body shows, from the same state. */}
          <span data-testid="ai.scope-compact" style={{ flex: 1, minWidth: 0 }}>
            {grant === null
              ? t("agent.composer.scopeNone")
              : preview === null
                ? t("agent.composer.scopeCountUnavailable")
                : t("agent.composer.scopeCount", { count: preview.newTotal })}
            {preview !== null ? ` · ${t("agent.composer.scopeExcluded", { count: preview.excludedCount })}` : null}
            {arm === "remote" ? ` · ${t("agent.scope.egressShort", { provider: providerName ?? "" })}` : null}
          </span>
          <Button
            type="button"
            variant="ghost"
            full={false}
            data-quiet="true"
            data-testid="ai.scope-expand"
            aria-expanded="false"
            aria-label={t("agent.scope.expand")}
            style={SCOPE_TOGGLE}
            onClick={() => setScopeOpen(true)}
          >
            <Icon name="info" size={16} />
          </Button>
        </div>
      )}

      {/* **The one place a user finds out agent mode is unavailable on the model
          they chose.** Two different failures get two different sentences: a
          verdict that came back failing MEASURED the model, while an
          unanswerable probe measured nothing, and telling that user their model
          is incapable is a diagnosis the inputs cannot support (their provider
          may simply have been unreachable for a moment). */}
      {refused && (
        <p data-testid="ai.composer-unsupported" style={MUTED}>
          {probeVerdict === "failed"
            ? t("agent.composer.unchecked")
            : t("agent.composer.unsupported")}
        </p>
      )}

      {deviceDocs.length > 0 || readingDevice || deviceError !== null ? (
        <div data-testid="ai.composer-device-attachments" style={DEVICE_CHIPS_STYLE}>
          {deviceDocs.map((doc) => (
            <span key={doc.id} data-testid="ai.composer-device-attachment" data-device-name={doc.name}>
              <Icon name="file-text" size={12} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {doc.name}
              </span>
              <span style={{ color: "var(--fg-3)" }}>{t("agent.attachments.deviceOnly")}</span>
              <Button
                variant="ghost"
                full={false}
                data-testid="ai.composer-device-attachment-remove"
                aria-label={t("agent.attachments.remove", { name: doc.name })}
                onClick={() => setDeviceDocs((rows) => rows.filter((row) => row.id !== doc.id))}
                style={{ padding: "0 var(--space-1)", height: 24 }}
              >
                <Icon name="x" size={12} />
              </Button>
            </span>
          ))}
          {readingDevice ? (
            <span data-testid="ai.composer-device-pending">{t("agent.attachments.readingDevice")}</span>
          ) : null}
          {deviceError !== null ? (
            <span data-testid="ai.composer-device-error" style={{ color: "var(--danger)" }}>
              {deviceError}
            </span>
          ) : null}
        </div>
      ) : null}

      <div style={composerBar(isRegular)} data-testid="ai.composer-bar">
        <input
          ref={deviceInput}
          type="file"
          accept="image/*,application/pdf,.md,.txt,.docx"
          capture="environment"
          multiple
          hidden
          data-testid="ai.composer-device-input"
          onChange={(event) => void readDeviceFiles(Array.from(event.currentTarget.files ?? []))}
        />
        <textarea
          data-testid="ai.composer-input"
          // A placeholder is not an accessible name: it disappears on input,
          // and this field is the only entry point to the whole AI surface.
          // The desktop twin carries both.
          aria-label={t("agent.composer.placeholder")}
          style={INPUT}
          rows={1}
          value={draft}
          placeholder={t("agent.composer.placeholder")}
          onChange={(e) => setDraft(e.target.value)}
        />
        {/* **One `+`, on the send side of the field** (owner, 2026-12-05: "bunun
            yerine tek + işareti olmalı ve bu tarafta değil send butonunun solunda
            olup gri backgroundlu kare olmalı"). It was an `image-plus` at the far
            LEFT of the bar, which is where iOS apps put a "surface" switch, not an
            attach action; the composer's own actions live together on the right,
            and a filled square is what separates a tool from the field beside it.
            The glyph is a plain `+` because the sheet it opens also carries the
            device picker — the same one-control-two-sources rule the desktop
            composer follows. */}
        <Button
          variant="secondary"
          full={false}
          data-testid="ai.composer-attach"
          aria-label={t("agent.attachments.fromDevice")}
          disabled={readingDevice}
          onClick={() => deviceInput.current?.click()}
          style={{ ...SQUARE_ICON_BUTTON_SM, background: "var(--bg-3)", border: "none", borderRadius: "var(--radius-2)", color: "var(--fg-1)" }}
        >
          <Icon name="plus" size={20} />
        </Button>
        {/* **One control, three states, no word** (owner, 2026-12-04). A label
            made this button twice the width of the icons beside it. */}
        {agent.running ? (
          <Button
            variant="secondary"
            full={false}
            data-testid="ai.composer-stop"
            aria-label={t("agent.progress.cancel")}
            onClick={stop}
            style={SQUARE_ICON_BUTTON_SM}
          >
            <Icon name="stop" size={18} />
          </Button>
        ) : (
          <Button
            data-testid="ai.composer-send"
            full={false}
            disabled={submitting || draft.trim().length === 0 || grant === null || probing || refused || readingDevice}
            aria-busy={submitting}
            aria-label={submitting ? t("agent.composer.sending") : t("editor.chrome.rightPanel.aiChat.send")}
            onClick={() => void send()}
            style={SQUARE_ICON_BUTTON_SM}
          >
            {submitting ? <Spinner size={16} /> : <Icon name="send" size={18} />}
          </Button>
        )}
      </div>
      {/* **The review OPENS when the run has something to review, and it is
          DERIVED rather than raised as an event.** A run that stopped to ASK is
          not a run to review, and every future path that settles a run would
          otherwise have to remember to open it: the resume after a scope
          approval is a second such path and would have been missed. Closing is
          not a second piece of state either, because `clearAgent()` drops the
          run, which is what makes the rule false again. */}
      {reviewable && (
        <AiReviewFlow
          titleOf={titleOf}
          bodyOf={bodyOf}
          {...(onNotesWritten === undefined ? {} : { onNotesWritten })}
          onClose={() => clearAgent()}
        />
      )}

      {/* NOT gated on a successful preview. The sheet is the only way to answer
          a run that is waiting, and gating it on the fetch would hide the
          decline button too, leaving the run stuck on an answer the user had no
          way to give. */}
      {awaiting !== null && runId !== null && (
        <AiScopeSheet
          request={awaiting.request}
          noteCount={expansion?.noteCount ?? null}
          excludedCount={expansion?.excludedCount ?? null}
          newTotal={expansion?.newTotal ?? null}
          reason={awaiting.reason}
          arm={arm}
          providerName={providerName}
          onApprove={() => {
            resumeRun();
            // Captured before the await, so a vault lock during the approval
            // invalidates the reply rather than being raced by it.
            const epoch = currentRunEpoch();
            void agentApproveScope(
              runId,
              // The same mapping the preview used, so the number the user read
              // is the set that gets frozen.
              grantForScopeRequest(awaiting.request),
              // The approved leg reports its cost too, or the figures would
              // freeze the moment a run widened its scope, which is precisely
              // when a user most wants to see them moving: widening is what
              // makes a run expensive.
              (progress) => void reportRunProgress(progress, epoch),
            )
              .then(async (result) => {
                if (!settleStep(result, epoch)) return;
                // The loop may ask to widen again after a grant. The run is
                // still paused, so the question stays held and nothing is
                // written until a leg actually settles.
                if (result.end.kind === "awaitingScope") return;
                const task = scopePauseTaskRef.current;
                scopePauseTaskRef.current = null;
                await persistPair([
                  { id: newTurnId(), kind: "text", role: "user", text: task ?? "" },
                  assistantTurnFromAgent(),
                ]);
                setAsked(null);
              })
              .catch(() => {
                // Epoch-checked: the success path is guarded transitively by
                // `settleStep`, and a failure that lands after the run was let
                // go of would otherwise clear a NEWER run's `running`.
                if (epoch !== currentRunEpoch()) return;
                const task = scopePauseTaskRef.current;
                scopePauseTaskRef.current = null;
                const sentence = t("agent.progress.expandFailed");
                failRun(sentence);
                // A failed approval is a turn too, the discipline the send path
                // applies: the held question and the refusal persist together.
                if (task !== null) {
                  void persistPair([
                    { id: newTurnId(), kind: "text", role: "user", text: task },
                    { id: newTurnId(), kind: "agent", role: "assistant", text: sentence, error: true },
                  ]);
                  setAsked(null);
                }
              });
          }}
          // Declining ENDS the run rather than continuing it narrower. The
          // model asked because it could not finish inside what it had, so
          // "carry on without it" is a promise neither client can keep.
          onDecline={() => {
            const task = scopePauseTaskRef.current;
            scopePauseTaskRef.current = null;
            void agentCancel(runId);
            // Declining ENDS the run, so the held question is never answered.
            // It still happened: persist it with the sentence the loop stopped
            // on rather than letting it vanish from history.
            if (task !== null) {
              void persistPair([
                { id: newTurnId(), kind: "text", role: "user", text: task },
                {
                  id: newTurnId(),
                  kind: "agent",
                  role: "assistant",
                  text: t("agent.progress.legFailed"),
                  error: true,
                },
              ]);
              setAsked(null);
            }
          }}
        />
      )}
      {sheetOpen ? (
        <AiHistorySheet
          variant="sidebar"
          activeId={activeId}
          onOpen={(id) => {
            void chatsRead(id)
              .then((payload) => {
                const turns = parseTranscript(payload);
                if (turns === null) {
                  setHistoryError(true);
                  return;
                }
                setActiveId(id);
                setOpenTurns(turns);
                setSheetOpen(false);
              })
              .catch(() => setHistoryError(true));
          }}
          onNew={() => {
            // A run still in flight holds the OLD id and turns in its closure:
            // letting it settle would append its answer to the conversation the
            // user just left, or restore that transcript over the new one.
            stop();
            clearAgent();
            setAsked(null);
            setPersistedRunId(null);
            scopePauseTaskRef.current = null;
            setActiveId(null);
            setOpenTurns([]);
          }}
          onDeleted={(id) => {
            if (activeId === id) {
              stop();
              clearAgent();
              setAsked(null);
              setPersistedRunId(null);
              scopePauseTaskRef.current = null;
              setActiveId(null);
              setOpenTurns([]);
            }
          }}
          onClose={() => setSheetOpen(false)}
        />
      ) : null}
      {memorySheetOpen ? (
        <MemorySheet onDeleted={() => {}} onClose={() => setMemorySheetOpen(false)} />
      ) : null}

      {/* The frozen proposal, read-only (myne-md/myne#741). It replaces the
          inline Before/After blocks that put two note bodies in a 280px bubble
          on every open. Nothing here writes: a frozen proposal may quote a note
          that has since changed, been trashed or moved folders, so the only
          affordance is close. */}
      {diffProposal !== null ? (
        <Sheet
          onClose={() => setDiffProposal(null)}
          style={{ maxHeight: "82%", display: "flex", flexDirection: "column" }}
        >
          {(close) => (
            <div
              data-testid="ai.proposal-diff"
              style={{ display: "flex", flexDirection: "column", minHeight: 0 }}
            >
              <div style={SHEET_HEADER}>
                <h2 style={SHEET_TITLE}>
                  {t("editor.chrome.rightPanel.aiChat.diffTitle")}
                </h2>
                <Button
                  variant="ghost"
                  full={false}
                  data-testid="ai.proposal-diff-close"
                  onClick={close}
                >
                  {t("common.close")}
                </Button>
              </div>
              <div
                data-testid="ai.proposal-diff-body"
                style={{ flex: 1, minHeight: 0, overflowY: "auto" }}
              >
                {diffProposal.edits.map((edit, i) => (
                  <div
                    key={`e${i}`}
                    data-testid="ai.proposal-edit"
                    data-note-id={edit.noteId}
                    style={{ borderBottom: "1px solid var(--line-1)" }}
                  >
                    {lineDiff(edit.anchor, edit.replacement).map((line, j) => (
                      <DiffLineView key={j} line={line} testIdPrefix="ai.proposal" />
                    ))}
                  </div>
                ))}
                {diffProposal.newNotes.map((note, i) => (
                  <div
                    key={`n${i}`}
                    data-testid="ai.proposal-new-note"
                    style={{ borderBottom: "1px solid var(--line-1)" }}
                  >
                    <div style={{ ...CAPTION, padding: "var(--space-2) 0 0" }}>
                      {t("common.newnote")}:{" "}
                      {note.title}
                    </div>
                    {lineDiff("", note.body).map((line, j) => (
                      <DiffLineView key={j} line={line} testIdPrefix="ai.proposal" />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
        </Sheet>
      ) : null}

      {/* Revert is a write, so it confirms first. The sentence states the one
          asymmetry the offer always carries: edits go back, creates stay. */}
      {revertConfirmRunId !== null ? (
        <Sheet onClose={() => setRevertConfirmRunId(null)}>
          {(close) => (
            <div
              data-testid="ai.revert-confirm"
              style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
            >
              <h2 style={SHEET_TITLE}>
                {t("editor.chrome.rightPanel.aiChat.revertConfirmTitle")}
              </h2>
              <p style={{ ...MUTED, margin: 0 }}>
                {t("editor.chrome.rightPanel.aiChat.revertConfirmBody")}
              </p>
              {/* The session-scoped disclosure `0561` requires, carried forward
                  into the confirm rather than dropped with the strip: the offer
                  is lost on lock or close, and the version history is the
                  durable path. */}
              <p style={{ ...MUTED, margin: 0 }}>{t("agent.undo.sessionOnly")}</p>
              <Button variant="secondary" data-testid="ai.revert-cancel" onClick={close}>
                {t("common.cancel")}
              </Button>
              <Button
                variant="secondary"
                data-testid="ai.revert-confirm-undo"
                disabled={undo.busy || undo.run?.runId !== revertConfirmRunId}
                onClick={() => {
                  void undo.undo();
                  close();
                }}
              >
                {t("agent.undo.action")}
              </Button>
            </div>
          )}
        </Sheet>
      ) : null}
    </>
  );
}
