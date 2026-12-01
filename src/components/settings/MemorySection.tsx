// MemoryPanel: the agent-memory + personality management surface
// (myne-md/myne#697, `decisions/ai/0590`).
//
// **Q7's full-management half.** The chat header popover (AiChatTab) is the
// discoverable half: it shows the live memory beside the conversation the
// wrong answer came from. This panel is the complete one: list, edit, delete,
// clear-all-with-confirm, and the personality editor. The two surfaces share
// the same lib module and the same commands; neither invents a second store.
//
// Everything here is behind the `ai_enabled` gate: AiPanel mounts this
// section only when AI is on (absent, not disabled), so there is no
// off-state to render. A memory section rendered editable while AI is off
// would be the one control claiming the assistant will remember something
// it cannot run to learn.
//
// Coded against the design canon: `SettingRow` + `panel-styles` tokens + the
// `Switch`/`Input` primitives, the same set every other settings section uses.

import { useCallback, useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  memoryDelete,
  memoryList,
  memoryRead,
  memoryWrite,
  personalityRead,
  personalityWrite,
  type MemoryListRow,
  type PersonalityDirective,
} from "../../lib/memory";
import { loadMemoryRoster, personalityDraftToDirectives } from "@myne/client-core/memory-roster";
import { EmptyState } from "../primitives/EmptyState";
import { SettingRow } from "./SettingRow";
import { SeedMemoryWizard, useSeedMemory } from "./SeedMemoryWizard";
import { IconButton } from "../primitives/IconButton";
import { Button } from "../primitives/Button";
import {
  BLOCK_STYLE,
  HELPER_STYLE,
  LABEL_STYLE,
} from "./panel-styles";

/** The roster shows this many rows and reveals the rest on request (#867 asked
 *  for a bound; a `maxHeight` list answered with a scrollbar inside the panel's
 *  own, and the panel is the scroll surface). */
const VISIBLE_MEMORY_ROWS = 5;

const LIST_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
  margin: 0,
  padding: 0,
  listStyle: "none",
};

/** Full width and centred: under a column of cards an inline link read as the
 *  last row's stray caption rather than the list continuing. */
const SHOW_MORE_STYLE: CSSProperties = {
  width: "100%",
  justifyContent: "center",
  marginTop: "var(--space-1)",
};

/** The panel's memory-wide controls sit beside the name of what they act on. */
const HEADING_ROW: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "var(--space-3)",
};

const HEADING_ACTIONS: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  flexShrink: 0,
};

/** A confirmation takes the width: its question is a sentence, its buttons are
 *  labels. */
const CONFIRM_ROW: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-2)",
  padding: "var(--space-3)",
  borderRadius: "var(--radius-2)",
  border: "1px solid var(--line-1)",
  background: "var(--paper-2)",
};

const CONFIRM_ACTIONS: CSSProperties = {
  display: "flex",
  gap: "var(--space-2)",
};

/** A group states its size beside its own name. */
const GROUP_HEADING_ROW: CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: "var(--space-2)",
};

const GROUP_TITLE: CSSProperties = {
  ...LABEL_STYLE,
  margin: 0,
};

const GROUP_COUNT: CSSProperties = {
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

/** The `N / cap` readout and, at the cap, the sentence that says what to do
 *  about it. Two elements because they are two facts, and the second only
 *  exists in one state. */
const COUNT_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  margin: "var(--space-1) 0 0",
};

const ROW_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  padding: "var(--space-2) var(--space-3)",
  borderRadius: "var(--radius-2)",
  border: "1px solid var(--line-1)",
  background: "var(--paper-2)",
};

const ROW_TEXT_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-sm)",
  color: "var(--fg-1)",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const ROW_META_STYLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
};

const LINK_BUTTON_STYLE: CSSProperties = {
  font: "inherit",
  fontSize: "var(--text-xs)",
  padding: "var(--space-1) var(--space-2)",
  borderRadius: "var(--radius-1)",
  border: "1px solid var(--line-1)",
  background: "var(--paper-2)",
  color: "var(--fg-1)",
  cursor: "pointer",
  transition: "background var(--duration-fast) var(--ease-standard)",
};

const TEXTAREA_STYLE: CSSProperties = {
  width: "100%",
  minHeight: 96,
  resize: "vertical",
  font: "inherit",
  fontSize: "var(--text-sm)",
  color: "var(--fg-1)",
  background: "var(--paper)",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-1)",
  padding: "var(--space-2)",
};

function formatUpdatedAt(updatedAt: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  return t("settings.memory.updatedAt", {
    val: new Date(updatedAt).toLocaleString(),
  });
}

/** One memory row: the text, its meta, and its edit/delete controls. */
function MemoryRow(props: {
  row: MemoryListRow;
  text: string | null;
  unreadable: boolean;
  disabled: boolean;
  onSaved: () => void;
  onDeleted: () => void;
  onShowToast: (message: string) => void;
  /** The row's testid; the seed group uses its own so a scenario can count the
   *  seed entries without also matching the Settings row that opens the wizard. */
  testId?: string;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const startEdit = useCallback(() => {
    setDraft(props.text ?? "");
    setEditing(true);
  }, [props.text]);

  const save = useCallback(async () => {
    setBusy(true);
    try {
      await memoryWrite(draft, props.row.id);
      props.onShowToast(t("settings.memory.savedToast"));
      setEditing(false);
      props.onSaved();
    } catch {
      props.onShowToast(t("settings.memory.saveFailed"));
    } finally {
      setBusy(false);
    }
  }, [draft, props, t]);

  if (editing) {
    return (
      <li style={ROW_STYLE} data-testid="settings.memory.row-editing">
        <textarea
          data-testid="settings.memory.edit-input"
          aria-label={t("common.edit")}
          value={draft}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          rows={3}
          spellCheck={false}
          style={TEXTAREA_STYLE}
        />
        <div style={{ display: "flex", gap: "var(--space-2)" }}>
          <button
            type="button"
            data-testid="settings.memory.save"
            disabled={busy || draft.trim().length === 0}
            onClick={() => void save()}
            style={LINK_BUTTON_STYLE}
          >
            {t("settings.memory.save")}
          </button>
          <button
            type="button"
            data-testid="settings.memory.cancel-edit"
            disabled={busy}
            onClick={() => setEditing(false)}
            style={LINK_BUTTON_STYLE}
          >
            {t("common.cancel")}
          </button>
        </div>
      </li>
    );
  }

  return (
    <li style={ROW_STYLE} data-testid={props.testId ?? "settings.memory.row"}>
      {props.row.quarantined ? (
        <p style={ROW_META_STYLE} data-testid="settings.memory.row-held">
          {t("settings.memory.heldForReview")}
        </p>
      ) : null}
      {props.unreadable ? (
        <p style={ROW_TEXT_STYLE} data-testid="settings.memory.row-unreadable">
          {t("settings.memory.entryUnreadable")}
        </p>
      ) : (
        <p style={ROW_TEXT_STYLE}>{props.text ?? ""}</p>
      )}
      {/* **When it last changed, and nothing else** (issue #970, item 12). The
          row used to end "· v1": `version` is the row's causal counter, the
          value conflict resolution compares, and a reader has no action it
          implies: there is no v2 to open and no history behind it. A number
          nobody can act on reads as an unexplained status. */}
      <p style={ROW_META_STYLE}>{formatUpdatedAt(props.row.updated_at, t)}</p>
      <div style={{ display: "flex", gap: "var(--space-2)" }}>
        <button
          type="button"
          data-testid="settings.memory.edit"
          disabled={props.disabled || props.unreadable}
          onClick={startEdit}
          style={LINK_BUTTON_STYLE}
        >
          {t("common.edit")}
        </button>
        <button
          type="button"
          data-testid="settings.memory.delete"
          disabled={props.disabled}
          onClick={() => {
            void memoryDelete(props.row.id)
              .then(() => {
                props.onShowToast(t("settings.memory.deletedToast"));
                props.onDeleted();
              })
              .catch(() => {
                props.onShowToast(t("settings.memory.deleteFailed"));
              });
          }}
          style={LINK_BUTTON_STYLE}
        >
          {t("settings.memory.deleteLabel")}
        </button>
      </div>
    </li>
  );
}

/** One roster list: `VISIBLE_MEMORY_ROWS` rows and a control that reveals the
 *  rest. Both groups use it, so the rule lives in one place. */
function MemoryRosterList(props: {
  rows: MemoryListRow[];
  texts: Record<string, string>;
  failedIds: ReadonlySet<string>;
  disabled: boolean;
  listTestId: string;
  rowTestId?: string;
  onSaved: () => void;
  onDeleted: () => void;
  onShowToast: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? props.rows : props.rows.slice(0, VISIBLE_MEMORY_ROWS);
  const hidden = props.rows.length - visible.length;

  return (
    <>
      <ul style={LIST_STYLE} data-testid={props.listTestId}>
        {visible.map((row) => (
          <MemoryRow
            key={row.id}
            row={row}
            text={props.texts[row.id] ?? null}
            unreadable={props.failedIds.has(row.id)}
            disabled={props.disabled}
            onSaved={props.onSaved}
            onDeleted={props.onDeleted}
            onShowToast={props.onShowToast}
            testId={props.rowTestId}
          />
        ))}
      </ul>
      {/* The count the link does not repeat is stated once, above the list. */}
      {hidden > 0 || expanded ? (
        <Button
          variant="ghost"
          data-testid={`${props.listTestId}-toggle`}
          onClick={() => setExpanded((v) => !v)}
          style={SHOW_MORE_STYLE}
        >
          {expanded ? t("settings.memory.showFewer") : t("settings.memory.showAll")}
        </Button>
      ) : null}
    </>
  );
}

/** The memory + personality section, rendered inside AiPanel (the AI rail).
 *
 *  `layout` places the two halves (myne-md/myne#867, on the user's read: the
 *  Advanced topic is two sections, "Preferences" holding the meeting prompt and
 *  the voice preferences, and "Memory" holding what the assistant remembers).
 *  The halves share one load and one busy flag, so they stay one component and
 *  the caller only decides WHERE each renders. Without it they render stacked,
 *  as before. */
export function MemorySection(props: {
  onShowToast: (message: string) => void;
  aiEnabled: boolean;
  layout?: (parts: { memory: ReactNode; personality: ReactNode }) => ReactNode;
}) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<MemoryListRow[] | null>(null);
  // The host's cap, not a constant here: see `MemoryListView`.
  const [cap, setCap] = useState<number | null>(null);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [personalityDraft, setPersonalityDraft] = useState("");
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [busy, setBusy] = useState(false);

  const [loadFailed, setLoadFailed] = useState(false);
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(new Set());
  // The seed status, because the panel heading hosts the seed action; a run that
  // applies re-reads the roster, which otherwise updates a mount later.
  const seed = useSeedMemory({ onApplied: () => void reload() });

  const reload = useCallback(async () => {
    try {
      // One read, shared with the phone's sheet: `client-core/memory-roster`
      // owns the loop that names an unreadable entry instead of dropping it.
      const view = await loadMemoryRoster({ memoryList, memoryRead, personalityRead });
      setRows(view.rows);
      setCap(view.cap);
      setTexts(view.texts);
      setFailedIds(view.failedIds);
      setPersonalityDraft(view.personalityDraft);
      setLoadFailed(false);
    } catch {
      // Report, never collapse to empty: an unreadable store read as empty
      // would let the next save persist that emptiness over real records
      // (§9.25.3 report-don't-empty). The draft is left untouched so a save
      // cannot overwrite what was never read.
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const clearAll = useCallback(async () => {
    if (rows === null) return;
    setBusy(true);
    try {
      for (const row of rows) {
        await memoryDelete(row.id);
      }
      props.onShowToast(t("settings.memory.clearedToast"));
      setConfirmingClear(false);
      void reload();
    } catch {
      props.onShowToast(t("settings.memory.deleteFailed"));
    } finally {
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, reload]);



  const savePersonality = useCallback(async () => {
    setBusy(true);
    const nextDirectives: PersonalityDirective[] = personalityDraftToDirectives(
      personalityDraft,
      Date.now(),
    );
    try {
      await personalityWrite(nextDirectives);
      props.onShowToast(t("settings.memory.personalitySavedToast"));
      void reload();
    } catch {
      props.onShowToast(t("settings.memory.personalitySaveFailed"));
    } finally {
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personalityDraft, reload, t]);

  const disabled = !props.aiEnabled || busy;

  const seedRows = rows === null ? [] : rows.filter((row) => row.origin === "seed");
  const learnedRows = rows === null ? [] : rows.filter((row) => row.origin !== "seed");

  const memory = (
    <div style={BLOCK_STYLE} data-testid="settings.memory-section">
      {/* `data-setting-anchor` here because the settings-search registry carries
          an `ai.memory` entry whose `id` IS the anchor a hit scrolls to, and it
          had none: search found "memory", navigated to the panel and scrolled
          to nothing (myne-md/myne#867). */}
      <div style={HEADING_ROW}>
        <h3
          data-setting-anchor="ai.memory"
          style={{ ...LABEL_STYLE, fontSize: "var(--text-md)", margin: 0 }}
        >
          {t("settings.memory.heading")}
        </h3>
        {/* Both memory-wide actions live on the heading: at the foot of the
            section they read as leftovers of the last list. */}
        <div style={HEADING_ACTIONS}>
          {confirmingClear ? null : (
            <Button
              variant="danger"
              data-testid="settings.memory.clear-all"
              disabled={disabled || rows === null || rows.length === 0}
              onClick={() => setConfirmingClear(true)}
            >
              {t("settings.memory.clearAllLabel")}
            </Button>
          )}
          <span
            data-testid="settings.memory.seed-row"
            data-setting-anchor="ai.memorySeed"
            data-seeded={seed.seeded ? "true" : "false"}
          >
            {seed.confirming ? null : (
              <Button
                variant={seed.seeded ? "secondary" : "primary"}
                data-testid="settings.memory.seed.open"
                disabled={!props.aiEnabled}
                onClick={seed.ask}
              >
                {seed.seeded
                  ? t("settings.memory.seed.rebuild")
                  : t("settings.memory.seed.title")}
              </Button>
            )}
          </span>
        </div>
      </div>

      {confirmingClear ? (
        <div style={CONFIRM_ROW} data-testid="settings.memory.clear-confirm-row">
          <p style={{ ...HELPER_STYLE, margin: 0 }}>{t("settings.memory.clearConfirm")}</p>
          <div style={CONFIRM_ACTIONS}>
            <Button
              variant="danger"
              data-testid="settings.memory.clear-confirm"
              disabled={disabled}
              onClick={() => void clearAll()}
            >
              {t("settings.memory.clearConfirmAction")}
            </Button>
            <Button
              variant="ghost"
              data-testid="settings.memory.clear-cancel"
              onClick={() => setConfirmingClear(false)}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      ) : null}

      {seed.confirming ? (
        <div style={CONFIRM_ROW} data-testid="settings.memory.seed.rebuild-confirm-row">
          <p style={{ ...HELPER_STYLE, margin: 0 }}>
            {t("settings.memory.seed.rebuildConfirm", {
              date: seed.created ?? "",
              count: seed.count,
            })}
          </p>
          <div style={CONFIRM_ACTIONS}>
            <Button
              data-testid="settings.memory.seed.rebuild-confirm"
              disabled={!props.aiEnabled}
              onClick={seed.confirm}
            >
              {t("settings.memory.seed.rebuild")}
            </Button>
            <Button
              variant="ghost"
              data-testid="settings.memory.seed.rebuild-cancel"
              onClick={seed.cancel}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      ) : null}

      <p style={HELPER_STYLE}>{t("settings.memory.helper")}</p>
      {/* The offer's one line of explanation, while there is no group below to
          name what the button builds. */}
      {seed.seeded ? null : <p style={HELPER_STYLE}>{t("settings.memory.seed.rowHelper")}</p>}

      {/* A limit owes the count and, at the cap, the action that unblocks it
          (#867). It counts BOTH groups and sits above them so their sizes add
          up to it: beside one list it read as that list's own length. */}
      {rows !== null && rows.length > 0 ? (
        <div style={COUNT_STYLE}>
          <span data-testid="settings.memory.count" style={HELPER_STYLE}>
            {t("settings.memory.count", { used: rows.length, cap: cap ?? rows.length })}
          </span>
          {cap !== null && rows.length >= cap ? (
            <span
              data-testid="settings.memory.at-cap"
              style={{ ...HELPER_STYLE, color: "var(--fg-1)" }}
            >
              {t("settings.memory.atCap")}
            </span>
          ) : null}
        </div>
      ) : null}

      {loadFailed ? (
        <div style={HELPER_STYLE}>
          <p data-testid="settings.memory.load-failed">{t("settings.memory.loadFailed")}</p>
          <button type="button" data-testid="settings.memory.retry" style={LINK_BUTTON_STYLE} onClick={() => void reload()}>
            {t("common.tryagain")}
          </button>
        </div>
      ) : rows === null ? null : rows.length === 0 ? (
        <EmptyState
          variant="firstRun"
          icon="book-open"
          size="sm"
          title={t("settings.memory.emptyTitle")}
          body={t("settings.memory.empty")}
          testId="settings.memory.empty"
        />
      ) : (
        <>
          {learnedRows.length > 0 ? (
            <div data-testid="settings.memory.learned-group" style={BLOCK_STYLE}>
              <div style={GROUP_HEADING_ROW}>
                <h4 style={GROUP_TITLE}>{t("settings.memory.learnedTitle")}</h4>
                <span style={GROUP_COUNT} data-testid="settings.memory.learned-group-meta">
                  {t("settings.memory.learnedCount", { count: learnedRows.length })}
                </span>
              </div>
              <MemoryRosterList
                rows={learnedRows}
                texts={texts}
                failedIds={failedIds}
                disabled={disabled}
                listTestId="settings.memory.list"
                onSaved={() => void reload()}
                onDeleted={() => void reload()}
                onShowToast={props.onShowToast}
              />
            </div>
          ) : null}
          {seedRows.length > 0 ? (
            <div
              data-testid="settings.memory.seed-group"
              style={{ ...BLOCK_STYLE, marginTop: "var(--space-4)" }}
            >
              <div style={GROUP_HEADING_ROW}>
                <h4 style={GROUP_TITLE}>{t("settings.memory.seed.groupTitle")}</h4>
                <span style={GROUP_COUNT} data-testid="settings.memory.seed-group-meta">
                  {t("settings.memory.learnedCount", { count: seedRows.length })}
                </span>
              </div>
              {seed.stale ? (
                <p data-testid="settings.memory.seed.stale" style={HELPER_STYLE}>
                  {t("settings.memory.seed.rowStale")}
                </p>
              ) : null}
              <MemoryRosterList
                rows={seedRows}
                texts={texts}
                failedIds={failedIds}
                disabled={disabled}
                listTestId="settings.memory.seed-list"
                rowTestId="settings.memory.seed-entry"
                onSaved={() => void reload()}
                onDeleted={() => void reload()}
                onShowToast={props.onShowToast}
              />
            </div>
          ) : null}
        </>
      )}

      <SeedMemoryWizard open={seed.open} onClose={seed.close} onApplied={seed.applied} />
    </div>
  );
  const personality = (
    // A setting row whose control is the save (myne-md/myne#867): the same
    // square bordered icon the meeting prompt's reset uses beside it, so the
    // two standing instructions in Preferences read as one kind of row.
    <SettingRow
      anchorId="ai.personality"
      testId="settings.memory.personality-block"
      label={t("settings.memory.personalityLabel")}
      helper={t("settings.memory.personalityHelper")}
      control={
        <IconButton
          icon="circle-check"
          label={t("settings.memory.personalitySaveLabel")}
          tooltip
          bordered
          disabled={disabled}
          testId="settings.memory.personality-save"
          onClick={() => void savePersonality()}
        />
      }
    >
      <textarea
        id="ai-personality"
        data-testid="settings.memory.personality-input"
        aria-label={t("settings.memory.personalityLabel")}
        value={personalityDraft}
        disabled={disabled}
        onChange={(e) => setPersonalityDraft(e.target.value)}
        rows={4}
        spellCheck={false}
        placeholder={t("settings.memory.personalityPlaceholder")}
        style={{ ...TEXTAREA_STYLE, background: "var(--paper)" }}
      />
    </SettingRow>
  );

  if (props.layout !== undefined) return <>{props.layout({ memory, personality })}</>;
  return (
    <>
      {memory}
      {personality}
    </>
  );
}
