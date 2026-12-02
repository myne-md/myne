// Query entry point for the Settings search (MYND-536). Builds each index
// entry's localized haystack — title + description + keywords + the owning
// panel's rail label — and runs the accent-folded matcher. Resolving the i18n
// keys at call time (not module load) keeps search text in the current language,
// consistent with the rest of the Settings shell.

import {
  visibleSettingsIndex,
  type SettingsIndexEntry,
} from "./settingsSearchIndex";
import { matchHaystacks } from "./matchSettings";

/** Minimal shape of react-i18next's `t` for the plain-key lookups here. */
type Translate = (key: string) => string;

/** The rail label i18n key for a panel (all live under `settings.shell.panels.*`). */
export function panelLabelKey(panelId: SettingsIndexEntry["panelId"]): string {
  return `settings.shell.panels.${panelId}`;
}

/**
 * Return the index entries matching `query`, best-match first. Including the
 * panel label in the haystack lets a panel name (e.g. "Appearance") surface all
 * of that panel's settings. An empty query returns every entry (index order).
 *
 * `developerModeEnabled` gates the entries tagged `developerGated` in the
 * index (the AI settings, MYND-593) — a search for "AI" or "model" must not
 * navigate into a panel the rail itself would refuse to show.
 *
 * `memberVault` gates the entries tagged `memberVaultGated` (myne-md/myne#885):
 * the shared-vault-unlock row renders only while a member vault is active, so a
 * search must not send a single-account user to an anchor that is not there.
 *
 * `hostSupportsGated` gates the entries tagged `hostSupportedGated` (hand test
 * 2026-12-01): the screen-capture row is omitted by its panel where the host
 * reports it cannot honour the setting, so the search must not offer it either.
 * Unlike the two above this one defaults OPEN, because the value is `false` only
 * when the host says so and an unresolved read must not hide a row that is
 * there.
 */
export function searchSettings(
  query: string,
  t: Translate,
  developerModeEnabled: boolean,
  memberVault = false,
  hostSupportsGated = true,
): SettingsIndexEntry[] {
  const candidates = visibleSettingsIndex(
    developerModeEnabled,
    memberVault,
    hostSupportsGated,
  ).map((entry) => ({
    item: entry,
    haystacks: [
      t(entry.titleKey),
      entry.descriptionKey ? t(entry.descriptionKey) : "",
      entry.keywordsKey ? t(entry.keywordsKey) : "",
      t(panelLabelKey(entry.panelId)),
    ],
  }));
  return matchHaystacks(candidates, query).map((m) => m.item);
}
