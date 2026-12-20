// Settings search results (MYND-536). Renders the matches for the current query
// as a panel-grouped listbox, or an explicit empty state. Selecting a row (click,
// or Enter on the keyboard-active row — Task 5) navigates to the owning panel and
// scrolls/flashes the setting (Task 4, via `onSelect`). Code-first against
// DESIGN.md tokens.

import { Fragment, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { SettingsIndexEntry } from "./settingsSearchIndex";
import { groupResultsByPanel } from "./resultsGrouping";
import { panelLabelKey } from "./searchSettings";
import { foldAccents } from "./foldAccents";
import { EmptyState } from "../../primitives/EmptyState";

const ROOT_STYLE: CSSProperties = {
  width: "100%",
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
};

const GROUP_HEADING_STYLE: CSSProperties = {
  fontSize: "var(--text-xs)",
  fontWeight: "var(--weight-semibold)" as CSSProperties["fontWeight"],
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--fg-3)",
  margin: "var(--space-3) 0 var(--space-1)",
};

const ROW_BASE_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 2,
  width: "100%",
  textAlign: "start",
  border: 0,
  background: "transparent",
  cursor: "pointer",
  padding: "var(--space-2) var(--space-3)",
  borderRadius: "var(--radius-1, 4px)",
  fontFamily: "var(--font-sans)",
};

const ROW_ACTIVE_STYLE: CSSProperties = {
  ...ROW_BASE_STYLE,
  background: "var(--paper-3)",
};

const ROW_TITLE_STYLE: CSSProperties = {
  fontSize: "var(--text-base)",
  color: "var(--fg-1)",
};

const ROW_DESCRIPTION_STYLE: CSSProperties = {
  fontSize: "var(--text-sm)",
  lineHeight: 1.45,
  color: "var(--fg-3)",
  display: "-webkit-box",
  WebkitBoxOrient: "vertical",
  WebkitLineClamp: 2,
  overflow: "hidden",
  overflowWrap: "anywhere",
};

const MATCH_STYLE: CSSProperties = {
  background: "var(--highlight)",
  color: "var(--fg-1)",
};

interface HighlightMap {
  folded: string;
  origin: number[];
}

function foldWithOrigin(text: string): HighlightMap {
  let folded = "";
  const origin: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const piece = foldAccents(text[i] ?? "").toLowerCase();
    for (let j = 0; j < piece.length; j += 1) {
      folded += piece[j] ?? "";
      origin.push(i);
    }
  }
  return { folded, origin };
}

function queryTerms(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .map((term) => foldAccents(term).toLowerCase())
    .filter((term) => term.length > 0);
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function highlight(text: string, terms: readonly string[]): ReactNode {
  if (text === "" || terms.length === 0) return text;
  const { folded, origin } = foldWithOrigin(text);
  const found: Array<[number, number]> = [];
  for (const term of terms) {
    let from = 0;
    while (from <= folded.length - term.length) {
      const at = folded.indexOf(term, from);
      if (at < 0) break;
      const start = origin[at];
      const end = origin[at + term.length - 1];
      if (start !== undefined && end !== undefined) found.push([start, end + 1]);
      from = at + term.length;
    }
  }
  if (found.length === 0) return text;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of mergeRanges(found)) {
    if (start > cursor) nodes.push(text.slice(cursor, start));
    nodes.push(
      <mark key={`${start}-${end}`} style={MATCH_STYLE}>
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

interface SettingsSearchResultsProps {
  results: SettingsIndexEntry[];
  query: string;
  /** Keyboard-active entry id (Task 5); undefined → no active highlight. */
  activeId?: string;
  onSelect: (entry: SettingsIndexEntry) => void;
}

export function SettingsSearchResults({
  results,
  query,
  activeId,
  onSelect,
}: SettingsSearchResultsProps) {
  const { t } = useTranslation();

  if (results.length === 0) {
    return (
      <div
        id="settings-search-results"
        role="listbox"
        aria-label={t("settings.search.resultsLabel")}
        style={ROOT_STYLE}
      >
        {/* The status role stays on a wrapper: the primitive sets none, and a
            screen reader has to hear that the typed query found nothing. */}
        <div role="status">
          <EmptyState
            variant="filtered"
            icon="search"
            size="sm"
            title={t("settings.search.empty", { query })}
            body={t("settings.search.emptyBody")}
            testId="settings.search-empty"
          />
        </div>
      </div>
    );
  }

  const groups = groupResultsByPanel(results);
  const terms = queryTerms(query);

  return (
    <div
      id="settings-search-results"
      role="listbox"
      aria-label={t("settings.search.resultsLabel")}
      style={ROOT_STYLE}
      data-testid="settings.search-results"
    >
      {groups.map((group) => (
        <Fragment key={group.panelId}>
          <div role="presentation" style={GROUP_HEADING_STYLE}>
            {t(panelLabelKey(group.panelId))}
          </div>
          {group.entries.map((entry) => {
            const active = entry.id === activeId;
            const description =
              entry.descriptionKey !== undefined ? t(entry.descriptionKey) : null;
            return (
              <button
                type="button"
                key={entry.id}
                id={`settings-search-result-${entry.id}`}
                role="option"
                aria-selected={active}
                data-testid="settings.search-result"
                data-setting-id={entry.id}
                data-panel={entry.panelId}
                data-active={active ? "true" : "false"}
                onClick={() => onSelect(entry)}
                style={active ? ROW_ACTIVE_STYLE : ROW_BASE_STYLE}
              >
                <span style={ROW_TITLE_STYLE}>
                  {highlight(t(entry.titleKey), terms)}
                </span>
                {description !== null && description !== "" && (
                  <span style={ROW_DESCRIPTION_STYLE}>
                    {highlight(description, terms)}
                  </span>
                )}
              </button>
            );
          })}
        </Fragment>
      ))}
    </div>
  );
}
