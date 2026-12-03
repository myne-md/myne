// A count, a word index or a position, written the way the active locale writes
// numbers (defect K19). `{filled} of 24 words` interpolated as a bare number is
// Western digits in an Arabic UI; the reader is told the phrase is short in a
// script the rest of the sentence does not use.
//
// # It delegates, and that is the point
//
// i18next already carries a `number` format built on `Intl.NumberFormat`, wired
// into its interpolator at init (`i18next`'s `Formatter`, reachable as
// `i18n.format`). This module is the phone-side door to that one formatter rather
// than a second `Intl.NumberFormat`: two instances of the same standard API are
// two chances to pass `.format(n)` without a locale, which is exactly how the
// Western digits got here. `prefs` and the reminder horizon reach the same
// formatter through `{{..., number}}` in the catalog, which is the better answer
// where the string is a translation; this is for the call sites that hand
// i18next a variable instead.
//
// The locale is read at CALL time from the instance, not captured at module
// load: a component rendered after a language switch counts in the new locale,
// because `useTranslation`'s subscribers re-render on that switch.

import i18n from "@myne/i18n";

/** `value` as the active locale (or `lng`) writes it. A non-finite value is
 *  passed through untouched rather than rendered as `ليس رقم`: a caller with an
 *  unset total is showing its own bug, and this helper must not disguise it. */
export function formatNumber(value: number, lng?: string): string {
  if (!Number.isFinite(value)) return String(value);
  return i18n.format(value, "number", lng ?? i18n.resolvedLanguage ?? i18n.language);
}
