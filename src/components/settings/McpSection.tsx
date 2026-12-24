// Settings > AI > External access, as its own topic (mcp external access rework,
// myne-md/myne#1052; original section myne-md/myne#923).
//
// # The shape of this surface
//
// Resting state is the connection list plus anything waiting for a decision. Adding
// a connection is a three-step flow that runs in its OWN modal
// area: pick the client, get that client's config path and snippet, then decide
// what it may use. Running it inline rather than in a dialog over Settings is why
// this file has no `onDialogOpenChange`: there is no nested modal left to tell the
// shell about.
//
// # The one thing the accept must never do
//
// Wait on a host read. `mcp_grant_preview` supplies the note count, and a failed
// read used to leave the previous build's Approve button disabled with nothing on
// screen saying why, which reads as "choose folders before I will let you approve".
// The host resolves the exclusion set at the write either way, so the count is the
// friendly extra and the claim is the sentence that renders without it.
//
// # The four claims that survive
//
// One line each, at the decision each belongs to, and none behind a disclosure:
// what a connected tool does with what it reads is outside Myne (the switch); a
// name is a label, not a password (the name field); what is shared grows with the
// vault (the scope paragraph); writes follow that read scope or stay limited to
// named folders, and every write keeps a restore point (the same paragraph).

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../notes/components/relativeTime";
import {
  acceptMcpReadRequest,
  acceptMcpWriteRequest,
  dismissMcpWriteRequest,
  revokeMcpConnection,
  setMcpConnectionGrant,
} from "../../lib/prefs";
import {
  readMcpExternalAccess,
  readMcpGrantPreview,
  type McpConnectionView,
  type McpExternalAccessView,
  type McpGrantPreview,
  type McpWriteRequestView,
} from "../../lib/mcp-access";
import {
  DEFAULT_CONNECTION_NAME,
  GENERIC_CLIENT,
  MCP_CLIENT_PRESETS,
  mcpSnippet,
  presetById,
  type McpClientPreset,
} from "../../lib/mcp-clients";
import { ClientMark } from "./mcp-client-marks";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { ModalShell } from "../primitives/ModalShell";
import { Icon } from "../primitives/Icon";
import { IconButton } from "../primitives/IconButton";
import { Input } from "../primitives/Input";
import { copyText } from "../../lib/clipboard";
import { writeText as clipboardWriteText } from "../../platform/clipboardManager";
import { FolderScopePicker } from "./FolderScopePicker";
import { FolderTreePicker } from "./FolderTreePicker";
import { listFolderPaths } from "../../notes/listFolderPaths";
import { folderKey } from "../../dialect/folderPath";
import { ScrollArea } from "../primitives/ScrollArea";
import type { SelectOption } from "../primitives/Select";
import { Switch } from "../primitives/Switch";
import { SettingRow } from "./SettingRow";
import { BLOCK_STYLE, HELPER_STYLE, LABEL_STYLE } from "./panel-styles";

const CODE_STYLE: CSSProperties = {
  display: "block",
  marginTop: "var(--space-2)",
  padding: "var(--space-2)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-sm)",
  color: "var(--fg-2)",
  background: "var(--paper-2)",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-1)",
  overflowX: "auto",
  whiteSpace: "pre-wrap",
  wordBreak: "break-all",
  userSelect: "all",
};

/** A connection is an entity: fill plus hairline, like the pending request above
 *  it. As a run of lines under a rule it read as more of the paragraph. */
const ROW_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  padding: "var(--space-3)",
  background: "var(--paper-2)",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-2)",
};

const REQUEST_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "var(--space-3)",
  padding: "var(--space-3)",
  background: "var(--paper-2)",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-2)",
};
// A request is a decision, not a scope line: own surface, buttons beside it.
const REQUEST_LINE_STYLE: CSSProperties = {
  ...HELPER_STYLE,
  color: "var(--fg-1)",
  flex: "1 1 240px",
  minWidth: 0,
};
const ROW_HEAD_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--space-3)",
};

const NAME_STYLE: CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-base)",
  fontWeight: "var(--weight-medium)" as CSSProperties["fontWeight"],
  color: "var(--fg-1)",
  minWidth: 0,
  overflowWrap: "anywhere",
};

const ACTIONS_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  flexShrink: 0,
};

const CARD_GRID_STYLE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
  gap: "var(--space-2)",
  marginTop: "var(--space-2)",
};

const CARD_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  padding: "var(--space-2)",
  minWidth: 0,
  textAlign: "left",
  font: "inherit",
  fontSize: "var(--text-sm)",
  color: "var(--fg-1)",
  background: "var(--paper-2)",
  border: "1px solid var(--line-1)",
  borderRadius: "var(--radius-2)",
  cursor: "pointer",
  transition: "border-color var(--duration-fast) var(--ease-standard)",
};

/** The steps already behind the user read as done, not merely inactive: accent
 *  metal and a check, so the strip answers "where am I" without reading titles. */
const TIMELINE_STEP_DONE_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  flex: 1,
  minWidth: 0,
  padding: "var(--space-2) var(--space-2)",
  fontSize: "var(--text-sm)",
  color: "var(--fg-1)",
  background: "transparent",
  border: "1px solid transparent",
  borderRadius: "var(--radius-2)",
};

/** One row per verb, with air between them: nine switched stacked edge to edge read
 *  as one block of chrome. */
const TOOL_LIST_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
};

const TOOL_ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "var(--space-3)",
  padding: "var(--space-1) 0",
};

/** The paragraphs behind the row's question mark: the longer account the surface's
 *  own copy left out on purpose (`myne-md/myne#1052`). A fact stated on the surface
 *  does not get a fourth paragraph here as well, which is why the client-side tool
 *  filter is absent: step 2 says it once. */
const EXPLANATION_KEYS = [
  "settings.ai.externalAccess.outsideMyne",
  "settings.ai.externalAccess.infoOneDoor",
  "settings.ai.externalAccess.infoNotACredential",
  "settings.ai.externalAccess.infoBudget",
] as const;

/** The wizard's action row: pinned to the bottom of the scrolling step body, so
 *  Approve is reachable on a short window instead of being scrolled off the
 *  dialog (myne-md/myne#1052). */
/** The dialog's decision band: outside the scroller, with its own edge. */
const FOOTER_STYLE: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
  gap: "var(--space-2)",
  padding: "var(--space-3) var(--space-5)",
  borderTop: "1px solid var(--line-1)",
};

/** One slot on the track: the button fills it so a click anywhere on the segment
 *  counts, and the slot itself never shrinks below its share. */
const TIMELINE_SLOT_STYLE: CSSProperties = {
  display: "flex",
  flex: 1,
  minWidth: 0,
};

/** The timeline track: one bar, the active step filled inside it. */
const TIMELINE_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "stretch",
  gap: "var(--space-1)",
  padding: "var(--space-1)",
  borderRadius: "var(--radius-2)",
  background: "var(--paper-2)",
  border: "1px solid var(--line-1)",
  marginBottom: "var(--space-4)",
};

const TIMELINE_STEP_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--space-2)",
  flex: 1,
  minWidth: 0,
  padding: "var(--space-2) var(--space-3)",
  borderRadius: "var(--radius-1)",
  fontSize: "var(--text-sm)",
  color: "var(--fg-3)",
};

const TIMELINE_STEP_ACTIVE_STYLE: CSSProperties = {
  ...TIMELINE_STEP_STYLE,
  color: "var(--fg-1)",
  background: "var(--paper)",
  boxShadow: "inset 0 0 0 1px var(--accent)",
};

/** The numbered disc beside a step's label, in the track's own metal. */
const TIMELINE_INDEX_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "var(--space-5)",
  height: "var(--space-5)",
  borderRadius: "var(--radius-pill)",
  border: "1px solid var(--line-1)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-xs)",
  flexShrink: 0,
};

/** One disclosure that holds CONTENT rather than helper copy. */
function Collapsible({
  label,
  detail,
  testId,
  children,
}: {
  label: string;
  detail: string;
  testId: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: "var(--space-3)" }}>
      <Button
        variant="ghost"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        data-testid={`${testId}-toggle`}
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--space-2)",
          width: "100%",
          justifyContent: "flex-start",
          // No horizontal inset put the caret on the dialog's edge.
          padding: "var(--space-2) var(--space-3)",
          fontSize: "var(--text-sm)",
          textAlign: "left",
        }}
      >
        <span
          style={{
            display: "inline-flex",
            transform: open ? "rotate(180deg)" : "rotate(0deg)",
            transition: "transform var(--duration-fast) var(--ease-standard)",
            color: "var(--fg-3)",
          }}
        >
          <Icon name="chevron-down" size={14} />
        </span>
        <span>{label}</span>
        <span style={{ color: "var(--fg-3)" }}>{detail}</span>
      </Button>
      {open && <div style={{ marginTop: "var(--space-2)" }}>{children}</div>}
    </div>
  );
}

/** One step, and the values the flow is carrying. */
interface FlowState {
  step: 1 | 2 | 3;
  /** `null` at step 1; a preset id once one is chosen. */
  presetId: string | null;
  /** A connection being re-approved, whose name may not be edited. */
  editing: string | null;
  name: string;
  /**
   * The one list, and what it MEANS is decided by `wholeVault` beside it:
   *
   * - whole vault (the default): this list is the folders to LEAVE OUT, and
   *   everything else is readable and writable.
   * - not the whole vault: this list is the folders to let in, and everything
   *   else is out.
   *
   * One array, two readings, because a person answers one question at a time and
   * the grant underneath still has exactly two fields (`derivedGrant`).
   */
  access: string[];
  /** Quiet AI/CLI-only exclusions: kept out of the access seed and not stored. */
  quietExcluded: string[];
  /** Read and write the whole vault, minus `access`. On by default: the common
   *  answer is "yes, my vault", and a consent screen that makes the user opt in
   *  to forty folders before the tool works teaches them to click through. */
  wholeVault: boolean;
  disabled: string[];
  /** Non-live states the connection may address: archive, conflict, template, trash. */
  visibleStates: string[];
}

export interface McpSectionProps {
  /** Told when the setup modal opens or closes, so the Settings shell can gate
   *  its own Esc handler on it (`myne-md/myne#1052`). */
  onDialogOpenChange?: (open: boolean) => void;
  /** `cli_enabled`: the ONE master switch for external access, on both doors. */
  enabled: boolean;
  onSetEnabled: (next: boolean) => void;
  /** Panel toast surface (wired by `AiPanel`; omitted in dev and in stories). */
  onShowToast?: (message: string) => void;
}

export function McpSection({
  onDialogOpenChange,
  enabled,
  onSetEnabled,
  onShowToast,
}: McpSectionProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<McpExternalAccessView | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [flow, setFlow] = useState<FlowState | null>(null);
  const [preview, setPreview] = useState<McpGrantPreview | null>(null);
  // The picker is a VIEW of the approval dialog, not a dialog over it: `picking`
  // swaps the body and the footer, `pickDraft` is what Cancel throws away.
  const [picking, setPicking] = useState(false);
  const [pickDraft, setPickDraft] = useState<string[]>([]);


  const reload = useCallback(() => {
    let alive = true;
    readMcpExternalAccess()
      .then((next) => {
        if (!alive) return;
        setView(next);
        setFailed(false);
      })
      .catch(() => {
        // A failed read is NOT "nothing is approved": those are different facts,
        // and the second would tell the person their vault is closed to external
        // clients when it may not be.
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => reload(), [reload]);

  useEffect(() => {
    onDialogOpenChange?.(flow !== null);
    return () => onDialogOpenChange?.(false);
  }, [flow !== null, onDialogOpenChange]);

  // What the one list means to the grant underneath: in explicit mode the selected
  // folders are the exact write scope, and every folder it does not name is excluded
  // from reads. In whole-vault mode it is the exclusion set and writes follow the
  // resulting read scope. A folder created later is readable without a second
  // approval, and follows-read makes it writable under the same grant.
  //
  // Two memos, not one: a single memo that also listed `preview` re-armed the
  // preview read on every render, which flipped the scope sentence between its
  // counted and count-free forms several times a second.
  const excludedFolders = useMemo(() => {
    if (flow === null) return [];
    // The whole vault, from the view: the preview's own `folders` are what the
    // CURRENT exclusion set leaves readable, so deriving from it would be circular.
    if (flow.wholeVault) return flow.access;
    const chosen = new Set(flow.access);
    return (view?.folders ?? []).filter(
      (folder) =>
        !chosen.has(folder) &&
        folder !== "" &&
        !flow.quietExcluded.includes(folder),
    );
  }, [flow, view]);

  // Explicit folder mode keeps the legacy exact allow list. Whole-vault mode uses
  // the follows-read grant instead: its empty exact list covers every readable
  // folder, including root and folders created after this approval.
  const writeFolders = useMemo(() => {
    if (flow === null || flow.wholeVault) return [];
    return flow.access;
  }, [flow]);

  // The read keys on the CONTENT of the exclusion set, because the array identity
  // changes on every recomputation while the contents do not.
  const excludedKey = excludedFolders.join("\u0000");

  useEffect(() => {
    if (flow === null || flow.step !== 3) return;
    setPreview(null);
    let alive = true;
    readMcpGrantPreview(excludedFolders)
      .then((next) => {
        if (alive) setPreview(next);
      })
      .catch(() => {
        if (alive) setPreview(null);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flow?.step, excludedKey]);

  useEffect(() => {
    if (flow === null) {
      setPreview(null);
      setPicking(false);
      setPickDraft([]);
    }
  }, [flow]);

  const pending = view?.writeRequests ?? [];
  /** The dialog's open state, and the one request it shows. Opening is the user's
   *  action (or the fact that a request ARRIVED): a dialog that re-opened itself on
   *  every render would fight the close button. */
  const [requestsOpen, setRequestsOpen] = useState(false);
  const pendingHead = pending[0] ?? null;
  // Arrival opens it once: a new pending set (a different first request) re-opens
  // the dialog the user closed, which is the difference between "not now" and
  // "never tell me again".
  const pendingKey = pendingHead === null ? "" : `${pendingHead.connection}\u0000${pendingHead.folder}\u0000${pendingHead.kind}`;
  const lastPendingKey = useRef<string>("");
  useEffect(() => {
    if (pendingKey === "" || pendingKey === lastPendingKey.current) return;
    lastPendingKey.current = pendingKey;
    setRequestsOpen(true);
  }, [pendingKey]);
  // Read wherever a folder is NAMED: the picker, and the rows that restate a grant.
  const folderLabels = useFolderLabels(flow !== null || pending.length > 0);

  const startNew = () => {
    setPreview(null);
    setFlow({
      step: 1,
      presetId: null,
      editing: null,
      name: "",
      access: [],
      quietExcluded: [],
      wholeVault: true,
      disabled: [],
      visibleStates: [],
    });
  };

  const startEdit = (row: McpConnectionView) => {
    setPreview(null);
    // The READABLE set: seeding from `write_folders` narrowed a whole-vault grant to root.
    const readable = row.legacy
      ? row.legacyFolders
      : (view?.folders ?? []).filter(
          (folder) => folder !== "" && !row.excludedFolders.includes(folder),
        );
    const quietExcluded = row.excludedFolders.filter(
      (folder) => !row.grantExcludedFolders.includes(folder),
    );
    const switchedOff = (row.tools ?? [])
      .filter((tool) => tool.availableInBuild && !tool.enabled)
      .map((tool) => tool.verb);
    const wholeVault =
      !row.legacy && (row.writeFollowsRead || row.grantExcludedFolders.length === 0);
    // A whole-vault edit upgrades old exact lists to follows-read. Do not switch
    // write verbs off merely because that legacy list omitted root or a folder
    // created since approval. An actually read-only grant still starts all writes
    // off; explicit folder mode retains its old exact-list preflight.
    const writesEverywhere = readable.every((folder) => row.writeFolders.includes(folder));
    const mayWrite = wholeVault
      ? row.writeFollowsRead || row.writeFolders.length > 0
      : !row.legacy && readable.length > 0 && writesEverywhere;
    const writeOff = mayWrite
      ? []
      : (row.tools ?? []).filter((tool) => tool.isWrite).map((tool) => tool.verb);
    const disabled = [...new Set([...switchedOff, ...writeOff])];
    setFlow({
      // A connection already approved has its client, its name and its scope, so
      // editing starts at the step that decides something.
      step: 3,
      presetId: null,
      editing: row.name,
      name: row.name,
      // Editing keeps whichever model the stored grant already expresses. A
      // non-legacy grant with an empty exclusion set IS the whole vault. A legacy
      // grant has an empty exclusion set too and is nothing of the sort: its
      // allow list is the whole truth about it, so it opens as a folder list.
      wholeVault,
      access: wholeVault ? row.grantExcludedFolders : readable,
      quietExcluded: wholeVault ? [] : quietExcluded,
      disabled,
      visibleStates: row.visibleStates ?? [],
    });
  };

  const chooseClient = (preset: McpClientPreset) =>
    setFlow((current) =>
      current === null
        ? current
        : {
            ...current,
            step: 2,
            presetId: preset.id,
            name: preset.id === GENERIC_CLIENT.id ? DEFAULT_CONNECTION_NAME : preset.id,
          },
    );

  const approve = async () => {
    if (flow === null) return;
    const name = flow.name.trim();
    if (name.length === 0) return;
    setBusy(true);
    try {
      const accepted =
        flow.visibleStates.length > 0
          ? await setMcpConnectionGrant(
              name,
              excludedFolders,
              writeFolders,
              flow.disabled,
              flow.wholeVault,
              flow.visibleStates,
            )
          : await setMcpConnectionGrant(
              name,
              excludedFolders,
              writeFolders,
              flow.disabled,
              flow.wholeVault,
            );
      if (!accepted) {
        onShowToast?.(t("settings.ai.externalAccess.grantFailed"));
        return;
      }
      setFlow(null);
      setPreview(null);
      reload();
    } catch {
      onShowToast?.(t("settings.ai.externalAccess.grantFailed"));
    } finally {
      setBusy(false);
    }
  };

  const acceptAll = async () => {
    // Decide the snapshot in its visible order. A stale row or a failed write must
    // not strand the rest of a burst; one reload afterwards reconciles every row
    // that was accepted, stale, or refused along the way.
    const requests = [...pending];
    if (requests.length === 0) return;
    setBusy(true);
    let accepted = 0;
    let failed = false;
    for (const request of requests) {
      try {
        const widened =
          request.kind === "read"
            ? await acceptMcpReadRequest(request.connection, request.folder)
            : await acceptMcpWriteRequest(request.connection, request.folder);
        if (widened) accepted += 1;
      } catch {
        failed = true;
      }
    }
    if (failed) {
      onShowToast?.(t("settings.ai.externalAccess.requestsAcceptAllFailed"));
    } else if (accepted > 0) {
      onShowToast?.(t("settings.ai.externalAccess.requestsAccepted", { count: accepted }));
    } else {
      onShowToast?.(t("settings.ai.externalAccess.requestStale"));
    }
    setBusy(false);
    reload();
  };

  const decide = async (request: McpWriteRequestView, accept: boolean) => {
    setBusy(true);
    try {
      if (accept) {
        const widened =
          request.kind === "read"
            ? await acceptMcpReadRequest(request.connection, request.folder)
            : await acceptMcpWriteRequest(request.connection, request.folder);
        onShowToast?.(
          widened
            ? t("settings.ai.externalAccess.requestAccepted", {
                folder: folderLabel(request.folder, t, folderLabels),
                connection: request.connection,
              })
            : t("settings.ai.externalAccess.requestStale"),
        );
      } else {
        await dismissMcpWriteRequest(request.connection, request.folder, request.kind);
      }
    } catch {
      onShowToast?.(t("settings.ai.externalAccess.requestFailed"));
    } finally {
      setBusy(false);
      reload();
    }
  };

  const revoke = async (name: string) => {
    setBusy(true);
    try {
      await revokeMcpConnection(name);
    } catch {
      onShowToast?.(t("settings.ai.externalAccess.revokeFailed"));
    } finally {
      setBusy(false);
      reload();
    }
  };

  const preset = flow?.presetId === null || flow?.presetId === undefined
    ? null
    : presetById(flow.presetId);

  const scopeLine = useMemo(() => {
    if (flow?.wholeVault) return t("settings.ai.externalAccess.scopeLineAll");
    if (preview !== null) {
      return t("settings.ai.externalAccess.scopeLine", {
        count: preview.noteCount,
        folders: preview.folderCount,
      });
    }
    // The claim without the number: it is true whether or not the host answered,
    // and it is the sentence the consent rests on.
    return t("settings.ai.externalAccess.scopeLineWords");
  }, [flow?.wholeVault, preview, t]);

  return (
    // No heading of its own — Connections names this door (myne-md/myne#1101).
    <div data-testid="settings.mcp-external-access">
      <div>
        <SettingRow
          anchorId="ai.external-access"
          testId="settings.mcp-enable"
          stateAttrs={{ "data-enabled": String(enabled) }}
          label={t("settings.ai.externalAccess.label")}
          helper={
            enabled
              ? t("settings.ai.externalAccess.helperOn")
              : t("settings.ai.externalAccess.helperOff")
          }
          explanation={EXPLANATION_KEYS.map((key) => t(key))}
          control={(helperId) => (
            <div style={ACTIONS_STYLE}>
              {/* An icon: the labelled button pushed the switch away from the row's
                  own name. The zero state keeps its labelled primary. */}
              {enabled && !failed && flow === null && view !== null && view.connections.length > 0 ? (
                <IconButton
                  icon="plus"
                  label={t("settings.ai.externalAccess.addConnection")}
                  bordered
                  onClick={startNew}
                  testId="settings.mcp-add"
                />
              ) : null}
              <Switch
                checked={enabled}
                onChange={onSetEnabled}
                ariaLabel={t("settings.ai.externalAccess.label")}
                ariaDescribedBy={helperId}
                testId="settings.mcp-enable-toggle"
              />
            </div>
          )}
        />
      </div>

      {/* A failed read is NOT an empty vault: this branch exists so the screen never
          tells the user nothing is approved when the truth is that nothing answered. */}
      {failed && (
        <div style={BLOCK_STYLE} data-testid="settings.mcp-failed">
          <p style={HELPER_STYLE}>{t("settings.ai.externalAccess.readFailed")}</p>
          <div style={ACTIONS_STYLE}>
            <Button variant="secondary" onClick={() => reload()} data-testid="settings.mcp-retry">
              {t("settings.ai.externalAccess.retry")}
            </Button>
          </div>
        </div>
      )}

      {/* **A request that is waiting is a DIALOG, not a block in the panel**
          (owner, 2026-12-05: "o yukarıda çıkması yerine dialog olarak çıksa daha
          iyi olur"). Two reasons, and the second is the one that decided it: the
          request is a permission decision that blocks someone else's tool, so it
          has to arrive rather than sit below a description the user may be
          reading; and the panel restated the whole grant card under it, so the
          answer and the context it needed were on separate scroll positions.

          What replaces it here is the DOORWAY: one row that says how many are
          waiting and reopens the dialog. A closed dialog must not hide a pending
          permission outright — that is how a request waits forever. */}
      {enabled && !failed && flow === null && pending.length > 0 && (
        <div
          style={BLOCK_STYLE}
          data-testid="settings.mcp-requests"
          data-request-count={String(pending.length)}
        >
          <p style={LABEL_STYLE} data-testid="settings.mcp-requests-title">
            {t("settings.ai.externalAccess.requestsTitle", { count: pending.length })}
          </p>
          <div style={ACTIONS_STYLE}>
            <Button
              variant="primary"
              onClick={() => setRequestsOpen(true)}
              data-testid="settings.mcp-requests-open"
            >
              {t("settings.ai.externalAccess.requestsReview")}
            </Button>
          </div>
        </div>
      )}

      {enabled && !failed && flow === null && pending.length > 0 && (
        <ModalShell
          open={requestsOpen}
          title={t("settings.ai.externalAccess.requestsTitle", { count: pending.length })}
          onClose={() => setRequestsOpen(false)}
          labelId="settings-mcp-requests-title"
          width={520}
          testId="settings.mcp-requests-dialog"
          closeLabel={t("common.close")}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--space-3)",
              maxHeight: "60vh",
              overflowY: "auto",
              padding: "0 var(--space-1) var(--space-1)",
            }}
          >
            <div style={ACTIONS_STYLE}>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void acceptAll()}
                data-testid="settings.mcp-requests-accept-all"
              >
                {t("settings.ai.externalAccess.requestAcceptAll")}
              </Button>
            </div>
            {/* Every pending decision stays visible. The backend queue holds a
                burst; replacing the tail with an "N more" line hid exactly the
                requests this dialog exists to answer. */}
            {pending.map((request) => (
              <div
                key={`${request.kind}:${request.connection}:${request.folder}`}
                style={REQUEST_STYLE}
                data-testid="settings.mcp-request"
                data-kind={request.kind}
              >
                <p style={REQUEST_LINE_STYLE}>
                  {request.kind === "read"
                    ? t("settings.ai.externalAccess.requestLineRead", {
                        connection: request.connection,
                        folder: folderLabel(request.folder, t, folderLabels),
                      })
                    : request.summary.length > 0
                      ? t("settings.ai.externalAccess.requestLineWriteTyped", {
                          connection: request.connection,
                          folder: folderLabel(request.folder, t, folderLabels),
                          summary: request.summary,
                        })
                      : t("settings.ai.externalAccess.requestLineWrite", {
                          connection: request.connection,
                          folder: folderLabel(request.folder, t, folderLabels),
                        })}
                </p>
                <div style={ACTIONS_STYLE}>
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void decide(request, true)}
                    data-testid="settings.mcp-request-accept"
                  >
                    {t("settings.ai.externalAccess.requestAccept")}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void decide(request, false)}
                    data-testid="settings.mcp-request-dismiss"
                  >
                    {t("settings.ai.externalAccess.requestDismiss")}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </ModalShell>
      )}

      {enabled && !failed && flow === null && view !== null && view.connections.length === 0 && (
        <div data-testid="settings.mcp-empty">
          <EmptyState
            variant="firstRun"
            icon="share-2"
            size="sm"
            frame={false}
            title={t("settings.ai.externalAccess.empty")}
            body={t("settings.ai.externalAccess.emptyBody")}
            action={
              <Button variant="primary" onClick={startNew} data-testid="settings.mcp-add">
                {t("settings.ai.externalAccess.addConnection")}
              </Button>
            }
          />
        </div>
      )}

      {/* ── the three steps, in their own modal ─────────────────────────── */}
      {enabled && flow !== null && (
        <ModalShell
          open
          title={
            flow.editing === null
              ? t("settings.ai.externalAccess.addConnection")
              : t("settings.ai.externalAccess.editConnection")
          }
          // Escape closes the view it is on: the tree goes back to the step, the
          // step closes the dialog.
          onClose={() => {
            if (picking) setPicking(false);
            else setFlow(null);
          }}
          labelId="settings-mcp-flow-title"
          width={640}
          // A bleeding body puts the scroll region's edge on the card's, so the
          // thumb lands at the modal edge instead of beside the switches.
          bodyBleed
          testId="settings.mcp-flow-modal"
        >
        <div
          style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
          data-testid="settings.mcp-flow"
          data-step={String(flow.step)}
        >
          {/* No strip on a change: the steps it offers are ones this act never
              walks. A different client is a revoke and an add. */}
          {flow.editing === null && !picking ? (
          <div
            // A margin, not extra padding: the band keeps its own inset from the
            // card edge instead of stretching to it (which clipped the border).
            style={{ ...TIMELINE_STYLE, margin: "var(--space-4) var(--space-5)" }}
            data-testid="settings.mcp-step-strip"
            role="list"
          >
            {[1, 2, 3].map((step) => {
              const done = step < flow.step;
              const current = step === flow.step;
              return (
                <span key={step} role="listitem" style={TIMELINE_SLOT_STYLE}>
                  <Button
                    variant="ghost"
                    aria-current={current ? "step" : undefined}
                    data-done={done ? "true" : undefined}
                    // Backwards only: a step is walkable once it was walked through.
                    disabled={!done}
                    onClick={() =>
                      setFlow((existing) =>
                        existing === null ? existing : { ...existing, step: step as 1 | 2 | 3 },
                      )
                    }
                    style={
                      current
                        ? TIMELINE_STEP_ACTIVE_STYLE
                        : done
                          ? TIMELINE_STEP_DONE_STYLE
                          : TIMELINE_STEP_STYLE
                    }
                    data-testid={`settings.mcp-step-${step}`}
                  >
                    <span
                      style={{
                        ...TIMELINE_INDEX_STYLE,
                        ...(current
                          ? { border: "1px solid var(--accent)", color: "var(--fg-1)" }
                          : done
                            ? {
                                border: "1px solid var(--accent)",
                                background: "var(--accent)",
                                color: "var(--accent-on)",
                              }
                            : {}),
                      }}
                    >
                      {/* The disc is already the shape; `circle-check` inside it
                          drew a second, thinner circle. */}
                      {done ? <Icon name="check" size={13} /> : String(step)}
                    </span>
                    <span
                      style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    >
                      {t(`settings.ai.externalAccess.step${step}Title`)}
                    </span>
                  </Button>
                </span>
              );
            })}
          </div>

          ) : null}

          {picking ? (
            <FolderTreePicker
              label={
                flow.wholeVault
                  ? t("settings.ai.externalAccess.excludeLabel")
                  : t("settings.ai.externalAccess.accessLabel")
              }
              placeholder={t("settings.ai.externalAccess.findFolder")}
              emptyText={t("settings.ai.externalAccess.noFolderMatches")}
              options={folderOptions(view?.folders ?? [], folderLabels, t)}
              draft={pickDraft}
              onToggle={(value) =>
                setPickDraft((current) =>
                  current.includes(value)
                    ? current.filter((entry) => entry !== value)
                    : [...current, value],
                )
              }
              testId="settings.mcp-folder-tree"
            />
          ) : (
          <ScrollArea
            style={{ maxHeight: "56vh" }}
            // The inset the bleeding body would have supplied. No scroll padding:
            // the decision band is a footer sibling of this scroller, not an
            // overlay on it, so nothing can sit between focus and the viewport.
            contentStyle={{
              padding: "var(--space-4) var(--space-5) var(--space-5)",
            }}
          >
          {flow.step === 1 && (
            <div data-testid="settings.mcp-step-clients">
              <p style={LABEL_STYLE}>{t("settings.ai.externalAccess.step1Question")}</p>
              <div style={CARD_GRID_STYLE} role="radiogroup">
                {MCP_CLIENT_PRESETS.map((client) => (
                  <Button
                    key={client.id}
                    variant="secondary"
                    role="radio"
                    aria-checked={flow.presetId === client.id}
                    // The row set `aria-checked` and nothing read it, so choosing
                    // a client changed nothing on screen. Accent is the canon's
                    // selected fill.
                    style={
                      flow.presetId === client.id
                        ? {
                            ...CARD_STYLE,
                            background: "var(--accent-soft)",
                            borderColor: "var(--accent)",
                          }
                        : CARD_STYLE
                    }
                    onClick={() => chooseClient(client)}
                    data-testid="settings.mcp-client"
                    data-client={client.id}
                  >
                    <ClientMark name={client.name} />
                    <span>{client.name}</span>
                  </Button>
                ))}
              </div>
              <p
                style={{ ...HELPER_STYLE, marginTop: "var(--space-2)" }}
                data-testid="settings.mcp-trademarks"
              >
                {t("settings.ai.externalAccess.trademarks")}
              </p>
              <Collapsible
                label={GENERIC_CLIENT.name}
                detail={t("settings.ai.externalAccess.otherClientsDetail")}
                testId="settings.mcp-other-clients"
              >
                <p style={HELPER_STYLE}>{t("settings.ai.externalAccess.otherClientsHelper")}</p>
                <code style={CODE_STYLE} data-testid="settings.mcp-generic-command">
                  {mcpSnippet(GENERIC_CLIENT, DEFAULT_CONNECTION_NAME)}
                </code>
              </Collapsible>
            </div>
          )}

          {flow.step === 2 && preset !== null && (
            <div data-testid="settings.mcp-step-config">
              <p style={LABEL_STYLE} data-testid="settings.mcp-config-path">
                {t("settings.ai.externalAccess.configPath", { path: preset.configPath })}
              </p>
              <div style={{ display: "flex", alignItems: "flex-start", gap: "var(--space-2)" }}>
                <code style={{ ...CODE_STYLE, flex: 1 }} data-testid="settings.mcp-snippet">
                  {mcpSnippet(preset, flow.name.trim() || DEFAULT_CONNECTION_NAME)}
                </code>
                <CopyButton text={mcpSnippet(preset, flow.name.trim() || DEFAULT_CONNECTION_NAME)} />
              </div>
              <p style={HELPER_STYLE} data-testid="settings.mcp-name-claim">
                {t("settings.ai.externalAccess.nameClaim")}
              </p>
              <div style={{ marginTop: "var(--space-2)" }}>
                <label style={LABEL_STYLE} htmlFor="mcp-connection-name">
                  {t("settings.ai.externalAccess.nameLabel")}
                </label>
                <Input
                  id="mcp-connection-name"
                  mono
                  value={flow.name}
                  onChange={(event) =>
                    setFlow((current) =>
                      current === null ? current : { ...current, name: event.target.value },
                    )
                  }
                  data-testid="settings.mcp-connection-name"
                />
              </div>
              {preset.clientSideToolList && (
                <p style={HELPER_STYLE} data-testid="settings.mcp-client-tools-note">
                  {t("settings.ai.externalAccess.clientToolsNote", { name: preset.name })}
                </p>
              )}
            </div>
          )}

          {flow.step === 3 && (
            <div
              data-testid="settings.mcp-step-scope"
              // A column with a gap, not a stack of blocks: the row, its one
              // paragraph and the folder list used to sit edge to edge.
              style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
            >
              <SettingRow
                testId="settings.mcp-whole-vault"
                helperTestId="settings.mcp-scope-line"
                stateAttrs={{ "data-whole-vault": String(flow.wholeVault) }}
                label={t("settings.ai.externalAccess.wholeVaultLabel")}
                helper={`${scopeLine} ${t("settings.ai.externalAccess.writeRestore")}`}
                control={(helperId) => (
                  <Switch
                    checked={flow.wholeVault}
                    onChange={(next) =>
                      setFlow((current) =>
                        current === null
                          ? current
                          : {
                              ...current,
                              wholeVault: next,
                              // The list means the opposite thing under the other
                              // reading, so it starts empty rather than inverting
                              // itself into a set nobody chose.
                              access: [],
                              quietExcluded: [],
                            },
                      )
                    }
                    testId="settings.mcp-whole-vault-toggle"
                    ariaLabel={t("settings.ai.externalAccess.wholeVaultLabel")}
                    ariaDescribedBy={helperId}
                  />
                )}
              />

              <FolderScopePicker
                // The block states the scope and the way in; the tree is the
                // dialog's OTHER view, swapped in place (hand test 2026-12-01), so
                // no second card stacks over this one.
                label={
                  flow.wholeVault
                    ? t("settings.ai.externalAccess.excludeLabel")
                    : t("settings.ai.externalAccess.accessLabel")
                }
                // **The summary has to describe the set the chips do.** In
                // whole-vault mode `flow.access` is the EXCLUSION set, so a fixed
                // "None left out" approved a grant with folders withheld under the
                // words of a grant with none (review of hand-test sweep, 2026-12-01).
                summary={
                  flow.wholeVault
                    ? flow.access.length === 0
                      ? t("settings.ai.externalAccess.excludeNothing")
                      : t("settings.ai.externalAccess.excludeCount", {
                          count: flow.access.length,
                        })
                    : scopeLine
                }
                openLabel={t("settings.ai.externalAccess.selectFolders")}
                onOpen={() => {
                  setPickDraft([...flow.access]);
                  setPicking(true);
                }}
                options={folderOptions(view?.folders ?? [], folderLabels, t)}
                selected={flow.access}
                onChange={(next) =>
                  setFlow((current) => (current === null ? current : { ...current, access: next }))
                }
                testId="settings.mcp-access-picker"
              />

              <div style={{ marginTop: "var(--space-3)" }}>
                <p style={LABEL_STYLE}>{t("settings.ai.externalAccess.toolsLabel")}</p>
                <div
                  style={TOOL_LIST_STYLE}
                  data-testid="settings.mcp-tools"
                  data-tool-count={String(toolRoster(view, flow).length)}
                >
                  {toolRoster(view, flow).map((tool) => (
                    <div
                      key={tool.verb}
                      style={TOOL_ROW_STYLE}
                      data-testid="settings.mcp-tool"
                      data-verb={tool.verb}
                    >
                      <span style={{ ...HELPER_STYLE, margin: 0 }}>
                        {verbLabel(tool.verb, t)}
                        {!tool.availableInBuild && (
                          <span style={{ color: "var(--fg-3)" }}>
                            {` · ${t("settings.ai.externalAccess.toolUnavailable")}`}
                          </span>
                        )}
                      </span>
                      <Switch
                        checked={tool.enabled}
                        disabled={!tool.availableInBuild || busy}
                        onChange={(next) =>
                          setFlow((current) => {
                            if (current === null) return current;
                            const disabled = next
                              ? current.disabled.filter((verb) => verb !== tool.verb)
                              : [...current.disabled, tool.verb];
                            return { ...current, disabled };
                          })
                        }
                        ariaLabel={verbLabel(tool.verb, t)}
                        testId={`settings.mcp-tool-${tool.verb}`}
                      />
                    </div>
                  ))}
                </div>
                <p style={HELPER_STYLE} data-testid="settings.mcp-tools-note">
                  {t("settings.ai.externalAccess.toolsNote", {
                    count: view?.readBudget?.notesPerWindow ?? 0,
                    minutes: Math.round((view?.readBudget?.windowSeconds ?? 0) / 60),
                  })}
                </p>
              </div>

              <div style={{ marginTop: "var(--space-3)" }} data-testid="settings.mcp-states">
                <p style={LABEL_STYLE}>{t("settings.ai.externalAccess.statesLabel")}</p>
                <p style={HELPER_STYLE}>{t("settings.ai.externalAccess.statesHelper")}</p>
                <div style={TOOL_LIST_STYLE}>
                  {(["archive", "conflict", "template", "trash"] as const).map((state) => {
                    const checked = flow.visibleStates.includes(state);
                    return (
                      <div
                        key={state}
                        style={TOOL_ROW_STYLE}
                        data-testid="settings.mcp-state"
                        data-state={state}
                      >
                        <span style={{ ...HELPER_STYLE, margin: 0 }}>
                          {t(`settings.ai.externalAccess.state.${state}`)}
                        </span>
                        <Switch
                          checked={checked}
                          disabled={busy}
                          onChange={(next) =>
                            setFlow((current) => {
                              if (current === null) return current;
                              const visibleStates = next
                                ? [...current.visibleStates.filter((s) => s !== state), state]
                                : current.visibleStates.filter((s) => s !== state);
                              return { ...current, visibleStates };
                            })
                          }
                          ariaLabel={t(`settings.ai.externalAccess.state.${state}`)}
                          testId={`settings.mcp-state-${state}`}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

            </div>
          )}
          </ScrollArea>
          )}

          {/* Outside the scroll region: as a sticky row inside it, the content
              showed through above and below the band. */}
          <div style={FOOTER_STYLE} data-testid="settings.mcp-flow-actions">
          {picking ? (
            <>
              <Button
                variant="secondary"
                onClick={() => setPicking(false)}
                data-testid="settings.mcp-folder-tree-cancel"
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const chosen = [...pickDraft];
                  setFlow((current) =>
                    current === null ? current : { ...current, access: chosen },
                  );
                  setPicking(false);
                }}
                data-testid="settings.mcp-folder-tree-done"
              >
                {t("common.done")}
              </Button>
            </>
          ) : flow.step === 1 ? (
            <Button
              variant="secondary"
              onClick={() => setFlow(null)}
              data-testid="settings.mcp-flow-cancel"
            >
              {t("common.cancel")}
            </Button>
          ) : flow.step === 2 ? (
            <>
            <Button
              variant="secondary"
              onClick={() =>
                setFlow((current) => (current === null ? current : { ...current, step: 1 }))
              }
              data-testid="settings.mcp-flow-back"
            >
              {t("settings.ai.externalAccess.back")}
            </Button>
            <Button
              variant="primary"
              disabled={flow.name.trim().length === 0}
              onClick={() =>
                setFlow((current) => (current === null ? current : { ...current, step: 3 }))
              }
              data-testid="settings.mcp-flow-next"
            >
              {t("settings.ai.externalAccess.next")}
            </Button>
            </>
          ) : (
            <>
            <Button
              variant="secondary"
              onClick={() =>
                setFlow((current) =>
                  current === null
                    ? current
                    : current.editing === null
                      ? { ...current, step: 2 }
                      : null,
                )
              }
              data-testid="settings.mcp-flow-back"
            >
              {flow.editing === null
                ? t("settings.ai.externalAccess.back")
                : t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={
                busy || flow.name.trim().length === 0
              }
              onClick={() => void approve()}
              data-testid="settings.mcp-approve"
            >
              {t("settings.ai.externalAccess.approve")}
            </Button>
            </>
          )}
          </div>
        </div>
        </ModalShell>
      )}

      {enabled && !failed && flow === null && view !== null && view.connections.length > 0 && (
        <div
          // Cards need more air between them than lines did.
          style={{ ...BLOCK_STYLE, gap: "var(--space-3)" }}
          data-testid="settings.mcp-connections"
          data-connection-count={String(view.connections.length)}
        >
          {view.connections.map((row, index) => (
            <div
              key={row.name}
              style={ROW_STYLE}
              data-testid="settings.mcp-connection"
              data-connection-index={String(index)}
            >
              <div style={ROW_HEAD_STYLE}>
                <span style={NAME_STYLE}>{row.name}</span>
                {/* Both acts on the line that names the connection (2026-11-27). */}
                <div style={ACTIONS_STYLE}>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => startEdit(row)}
                    data-testid="settings.mcp-edit"
                  >
                    {row.legacy
                      ? t("settings.ai.externalAccess.approveAgain")
                      : t("settings.ai.externalAccess.editExclusions")}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void revoke(row.name)}
                    data-testid="settings.mcp-revoke"
                  >
                    {t("settings.ai.externalAccess.revoke")}
                  </Button>
                </div>
              </div>
              <p style={HELPER_STYLE} data-testid="settings.mcp-read-scope">
                {readScopeLabel(row, t)}
              </p>
              <p style={HELPER_STYLE} data-testid="settings.mcp-write-scope">
                {writeScopeLabel(row, t)}
              </p>
              <p style={HELPER_STYLE} data-testid="settings.mcp-tools-scope">
                {toolsLine(row, t)}
              </p>
              {(row.visibleStates ?? []).length > 0 && (
                <p style={HELPER_STYLE} data-testid="settings.mcp-visible-states">
                  {t("settings.ai.externalAccess.statesSummary", {
                    states: (row.visibleStates ?? []).map((state) =>
                      t(`settings.ai.externalAccess.state.${state}`),
                    ).join(", "),
                  })}
                </p>
              )}
              <WhenLine row={row} />
            </div>
          ))}
        </div>
      )}

      {enabled && !failed && flow === null && view !== null && (view.audit ?? []).length > 0 && (
        <div style={BLOCK_STYLE} data-testid="settings.mcp-audit">
          <p style={LABEL_STYLE}>{t("settings.ai.externalAccess.auditLabel")}</p>
          <p style={HELPER_STYLE}>{t("settings.ai.externalAccess.auditHelper")}</p>
          {(view.audit ?? []).slice(0, 20).map((row, index) => (
            <p
              key={`${row.atMs}-${index}`}
              style={HELPER_STYLE}
              data-testid="settings.mcp-audit-row"
              data-outcome={row.outcome}
            >
              {t("settings.ai.externalAccess.auditLine", {
                time: new Date(row.atMs).toLocaleTimeString(),
                connection: row.connection,
                verb: verbLabel(row.verb, t),
                target: row.target ?? "—",
                outcome: row.outcome,
                ms: row.durationMs,
              })}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** The snippet's copy control: feedback lands on the control, not in a toast. */
function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [confirmed, setConfirmed] = useState(false);
  useEffect(() => {
    if (!confirmed) return;
    const timer = window.setTimeout(() => setConfirmed(false), 1500);
    return () => window.clearTimeout(timer);
  }, [confirmed]);
  return (
    <IconButton
      icon="copy"
      label={t("settings.ai.externalAccess.copySnippet")}
      confirmed={confirmed}
      onClick={() => {
        // The copy confirms itself: a tick on the control, and the shared helper
        // announces it. No toast for a success.
        void copyText(clipboardWriteText, text, {
          // Silent on both sides: the tick on the control IS the feedback
          // (`agent-tooling` copy rule), so nothing is announced twice.
          onSuccess: { kind: "silent", reason: "the control shows a tick" },
          onFailure: { kind: "silent", reason: "a failed copy leaves the control un-ticked" },
        }).then((ok) => {
          if (ok) setConfirmed(true);
        });
      }}
      testId="settings.mcp-copy"
    />
  );
}

/** The switch bank for a connection being edited, or the catalog for a new one. */
function toolRoster(
  view: McpExternalAccessView | null,
  flow: FlowState,
): { verb: string; enabled: boolean; availableInBuild: boolean }[] {
  const stored = view?.connections.find((row) => row.name === flow.editing)?.tools ?? [];
  if (stored.length > 0) {
    return stored.map((tool) => ({
      verb: tool.verb,
      // The switch bank reflects the flow's own edits, not the stored state.
      enabled: tool.availableInBuild && !flow.disabled.includes(tool.verb),
      availableInBuild: tool.availableInBuild,
    }));
  }
  // A connection that is not approved yet has no stored row, so the switches come
  // from the host's own catalog: a first-run vault has no connection to borrow one
  // from, and an empty switch bank on the first approval screen is the failure this
  // field exists to remove.
  const catalog = view?.toolCatalog ?? [];
  return catalog.map((tool) => ({
    verb: tool.verb,
    enabled: tool.availableInBuild && !flow.disabled.includes(tool.verb),
    availableInBuild: tool.availableInBuild,
  }));
}

/** The vault's own capitalisation, not the grant's: a grant stores the canonical
 *  form, so a folder named "Inbox" printed as "inbox". Keyed by the folded path
 *  too, and carrying both readings a surface needs (`label` for the tree,
 *  `path` for a sentence).
 */
interface FolderName {
  label: string;
  path: string;
}

function useFolderLabels(enabled: boolean): ReadonlyMap<string, FolderName> {
  const [labels, setLabels] = useState<ReadonlyMap<string, FolderName>>(new Map());
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void listFolderPaths()
      .then((paths) => {
        if (!live) return;
        const counts = new Map<string, number>();
        for (const entry of paths) {
          counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
        }
        const resolved = new Map<string, FolderName>();
        for (const entry of paths) {
          const path = entry.path.replace(/\/+$/, "");
          // Two same-named folders are told apart by their full path; the unique
          // case may use the leaf name, which is what the tree reads like.
          const name: FolderName = {
            label: (counts.get(entry.label) ?? 0) > 1 ? path : entry.label,
            path: (counts.get(entry.label) ?? 0) > 1 ? path : entry.path.replace(/\/+$/, ""),
          };
          name.path = path;
          resolved.set(entry.path, name);
          const folded = folderKey(entry.path);
          if (!resolved.has(folded)) resolved.set(folded, name);
        }
        setLabels(resolved);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [enabled]);
  return labels;
}

function folderOptions(
  folders: readonly string[],
  labels: ReadonlyMap<string, FolderName>,
  t: (key: string, options?: Record<string, unknown>) => string,
): SelectOption<string>[] {
  return folders.map((folder) => ({
    value: folder,
    label:
      folder === ""
        ? t("settings.ai.externalAccess.rootFolder")
        : (labels.get(folder)?.label ?? folder.replace(/\/+$/, "")),
  }));
}

function folderLabel(
  folder: string,
  t: (key: string, options?: Record<string, unknown>) => string,
  labels?: ReadonlyMap<string, FolderName>,
): string {
  if (folder === "") return t("settings.ai.externalAccess.rootFolder");
  // The display PATH, not the indented label: this string lands inside a
  // sentence, where a tree's leading whitespace reads as a typo.
  const resolved = labels?.get(folder) ?? labels?.get(folderKey(folder));
  if (resolved !== undefined) return resolved.path;
  return folder.replace(/\/+$/, "");
}

function verbLabel(
  verb: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const known = [
    "note_search",
    "note_read",
    "vault_list",
    "vault_state",
    "note_create",
    "note_append",
    "note_set_field",
    "note_move",
    "note_edit",
    // The four reads that joined in myne-md/myne#1077. Each gets a label rather
    // than its wire name, because the wire name is written for a model and the
    // switch bank is read by a person deciding what may leave the vault.
    "attachment_list",
    "attachment_read",
    "calendar_read",
    "view_list",
  ];
  if (!known.includes(verb)) return verb;
  return t(`settings.ai.externalAccess.verb.${verb}`);
}

function readScopeLabel(
  row: McpConnectionView,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (row.legacy) return t("settings.ai.externalAccess.needsReapproval");
  if (row.folderCount === 0) return t("settings.ai.externalAccess.readNothing");
  if (row.excludedFolders.length === 0) return t("settings.ai.externalAccess.wholeVault");
  return t("settings.ai.externalAccess.readSummary", {
    count: row.noteCount,
    folders: row.folderCount,
  });
}

function writeScopeLabel(
  row: McpConnectionView,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (row.legacy || (!row.writeFollowsRead && row.writeFolders.length === 0)) {
    return t("settings.ai.externalAccess.writeNone");
  }
  if (row.writeFollowsRead) {
    return t("settings.ai.externalAccess.writeWholeVault");
  }
  // An exact list describes only its selected folders, even when that list happens
  // to include root and every folder that exists today: it does not cover future
  // folders, so it must not borrow the follows-read sentence.
  return t("settings.ai.externalAccess.writeScopeCount", { count: row.writeFolders.length });
}

function toolsLine(
  row: McpConnectionView,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const off = (row.tools ?? []).filter((tool) => tool.availableInBuild && !tool.enabled);
  if (off.length === 0) return t("settings.ai.externalAccess.toolsAll");
  return t("settings.ai.externalAccess.toolsOff", {
    count: off.length,
    verbs: off.map((tool) => verbLabel(tool.verb, t)).join(", "),
  });
}

function WhenLine({ row }: { row: McpConnectionView }) {
  const { t } = useTranslation();
  const approved = formatRelativeTime(new Date(row.approvedAt * 1000));
  const used = row.lastUsedAt === null ? null : formatRelativeTime(new Date(row.lastUsedAt * 1000));
  return (
    <p style={HELPER_STYLE} data-testid="settings.mcp-when">
      {used === null
        ? t("settings.ai.externalAccess.whenLineNever", { approved })
        : t("settings.ai.externalAccess.whenLine", { approved, used })}
    </p>
  );
}
