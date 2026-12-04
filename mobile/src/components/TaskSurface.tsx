// The mobile task surface (MYND-620, task 2; view redesigned myne-md/myne#656).
//
// **One component, both scopes.** The vault-wide destination and the note-scoped
// sheet differ by one prop.
//
// It renders the **desktop's own `TaskListPanel`**, aliased in as
// `@myne/task-panel`. That is stronger than consuming just the row: the filter
// row, the sections, the windowing, the four empty states and the sort order are
// identical to the desktop **by construction** rather than by two implementations
// agreeing. This file adds data, state and platform IO, and no task behaviour.
//
// The old mobile-only `TaskScopeStrip` is retired: folder/tag narrowing is now
// one of the shared filter row's axes, so there is no second scope control to
// drift from the desktop's.

import { useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { TaskFilterBuilder, TaskListPanel } from "@myne/task-panel";
import { Sheet } from "./misc";
import { DEFAULT_TASK_VIEW, type TaskView } from "@myne/task-view";
import { todayLocal } from "@myne/task-filters";
import { setTaskCompleted, setTaskField, useVaultTasks, type VaultTask } from "../lib/tasks";
import { SCREEN_TOP } from "../components";

export type TaskSurfaceScope =
  /** Every task in the vault - the bottom-bar destination and its sidebar tab. */
  | { kind: "vault" }
  /** Only the open note's tasks - the editor sheet and its sidebar tab. */
  | { kind: "note"; noteId: string };

export type TaskSurfaceProps = {
  scope: TaskSurfaceScope;
  /** Per-note tags, for the filter row's tag half. */
  tagsOf?: (noteId: string) => readonly string[];
  /** Open the task's note at its line. Absent → rows are not openable. */
  onOpen?: (task: VaultTask) => void;
  /** True when the caller already renders a page header (the AppHeader) above
   *  this surface, so the surface must not add its own status-bar clearance. */
  insideHeader?: boolean;
  /** Drop the source-note column, for a phone-width surface. The vault-wide list
   *  keeps it on a tablet, where there is room for one more fact per row. */
  compactWidth?: boolean;
  /** Injected in tests; production reads the local calendar day. */
  today?: string;
  testIdPrefix?: string;
  /**
   * Controlled view state. The caller (EditorFlow) owns it so the view
   * survives destination re-entry: every mount here is conditional, so
   * component-local state would reset on each leave (myne-md/myne#656
   * review). Absent → the surface keeps its own, for standalone mounts.
   */
  view?: TaskView;
  onViewChange?: (next: TaskView) => void;
  /** The page's own title, rendered above the panel's toolbar. Absent on a
   *  note-scoped mount, which sits inside the note it belongs to. */
  pageTitle?: string;
};

export function TaskSurface({
  scope,
  tagsOf,
  onOpen,
  today,
  testIdPrefix,
  insideHeader = false,
  compactWidth = false,
  view: controlledView,
  onViewChange,
  pageTitle,
}: TaskSurfaceProps): ReactNode {
  // Uncontrolled fallback for standalone mounts; EditorFlow passes both props
  // and this state stays unused there.
  const [ownView, setOwnView] = useState<TaskView>(DEFAULT_TASK_VIEW);
  const view = controlledView ?? ownView;
  const handleViewChange = onViewChange ?? setOwnView;
  const { tasks } = useVaultTasks();

  // The note-scoped surface narrows the SAME vault-wide fetch rather than asking
  // the backend for one note's tasks - `vault_indices_tasks` is deliberately
  // unparameterized, so every surface filters the one list.
  const visible = useMemo(
    () => (scope.kind === "note" ? tasks.filter((t) => t.noteId === scope.noteId) : tasks),
    [tasks, scope],
  );

  return (
    // The task DESTINATIONS are full screens, so the host supplies the page
    // frame the shared panel expects and does not carry itself: status-bar
    // clearance on top and the canon's 20px gutter on the sides. Without it the
    // search field rendered UNDER the status bar and every row sat against the
    // bezel (owner, 2026-11-27: "tasks panellerinin padding ve marginleri çok
    // yanlış").
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        // The host owns the frame: `SCREEN_TOP` unless an AppHeader already sits
        // above this surface, and no extra gutter — the panel's own row padding
        // is the gutter, and adding 20pt to it made every row sit 32pt in from
        // the bezel (owner, 2026-11-27 round 2: "sol sağ padding şimdi de aşırı
        // fazla").
        ...(insideHeader ? { paddingTop: 0 } : { paddingTop: SCREEN_TOP }),
        // One page gutter, `--space-3` + `--space-2` = 20, matching every other
        // mobile page. The panel's own toolbar padding is `--space-3`, so the
        // wrapper contributes the missing `--space-2` and rows/headings take
        // `--space-3` themselves from the same var: checkbox, section label and
        // search field all land on 20 and cannot drift apart (owner, 2026-11-27
        // round 4: "checkmarklar hâlâ search ile eşit değil").
        paddingInline: "var(--space-2)",
        ["--task-row-inset" as string]: "var(--space-3)",
      }}
    >
      {/* The page header, in the same grammar the Files and Templates pages use:
          one bold title, then the controls that belong to it (owner, 2026-12-04:
          the Tasks destination had no title at all and opened straight onto a
          search field, so nothing on the screen said which list you were in). */}
      {pageTitle !== undefined && (
        <div style={{ flex: "none", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-3)", paddingInline: "var(--task-row-inset)", paddingBottom: "var(--space-2)" }}>
          <h1
            data-testid={`${testIdPrefix ?? "tasks"}.title`}
            style={{ margin: 0, fontSize: 32, fontWeight: 700, letterSpacing: "-0.025em", color: "var(--fg-display)" }}
          >
            {pageTitle}
          </h1>
        </div>
      )}
      <TaskListPanel
      tasks={visible}
      view={view}
      today={today ?? todayLocal()}
      // The row decides for itself what context to show: the source note is
      // redundant in a note-scoped list and essential in a vault-wide one.
      rowScope={scope.kind === "note" ? "note" : "vault"}
      // Touch-sized checkboxes: the shared dense 14px box is a mouse target.
      roomyBox
      // One line, because the windowed list owns a FIXED row height and a
      // two-line row overflowed into its neighbour (owner, 2026-11-27 round 3:
      // "rowlarda bir crop var"). The narrow screen is answered by dropping the
      // source-note column instead — see `showNoteTitle`.
      {...(compactWidth ? { showNoteTitle: false } : {})}
      // The desktop builder is a two-pane popover anchored to the toolbar. On a
      // phone that reads as a stray dropdown floating over the list, so the same
      // content is hosted in a bottom sheet instead.
      // The sheet covers the SCREEN, not the toolbar: `filterSheet` renders in
      // the panel's toolbar row, and a Sheet is `position: absolute; inset: 0`,
      // so in place it would size itself to that ~70pt row and put the builder
      // above the top edge. Portalling to the body gives it the viewport its
      // bottom-dock geometry assumes (PR #59 review).
      filterSheet={({ view: filterView, onViewChange, onClose, folderOptions, noteOptions, tagOptions, testIdPrefix: prefix }) =>
        createPortal(
          <Sheet onClose={onClose}>
            <TaskFilterBuilder
              inline
              view={filterView}
              onViewChange={onViewChange}
              onClose={onClose}
              folderOptions={folderOptions}
              noteOptions={noteOptions}
              tagOptions={tagOptions}
              testIdPrefix={prefix}
            />
          </Sheet>,
          document.body,
        )
      }
      {...(tagsOf === undefined ? {} : { tagsOf })}
      onViewChange={handleViewChange}
      // The write goes through the SHARED sequence with mobile IO - including
      // the content-hash guard, without which a sync pull-apply racing a
      // checkbox flip would be clobbered.
      onToggle={(task) => void setTaskCompleted(task, !task.completed).catch(() => {})}
      // The row's field control (myne-md/myne#884 task 8). Mobile declares the
      // docked presentation, so it opens the bottom sheet; the surface is the
      // shared list panel, so this is one prop rather than a second component.
      onWriteField={(task, kind, value) => setTaskField(task, kind, value)}
      {...(onOpen === undefined ? {} : { onOpen })}
      {...(testIdPrefix === undefined ? {} : { testIdPrefix })}
      />
    </div>
  );
}
