// @vitest-environment jsdom
//
// Numerals in a count (defect K19). `filled of 24 words` interpolated as a bare
// number is Western digits in an Arabic UI, and the reader is told the phrase is
// short in a script the rest of the sentence does not use.
//
// Two halves, and the second is not decoration:
//
//  * the counter under the single-field phrase entry goes through the shared
//    formatter, so an RTL locale reads its own digits;
//  * the numbered cells stay ASCII, because they sit in the same `dir="ltr"` run
//    as the words whose ORDER is part of the secret (see
//    `recoveryGridDirection.test.tsx`). Formatting there would put a second
//    numeral system inside the one run that must read left to right.
//
// The formatter is i18next's own `number` format (`i18n.format`), built on
// `Intl.NumberFormat`; the assertion on `formatNumber` alone would pass over a
// second hand-rolled translator, so the RENDERED sentence is asserted too.
//
// The wired case asks for `fa` rather than `ar` on purpose. CLDR's default
// numbering system for bare `ar` is Latin digits in this ICU build
// (`Intl.NumberFormat("ar").format(24)` is `24`), so `ar` would prove nothing
// about the wiring; `fa` is RTL, ships, and formats in Extended Arabic-Indic
// digits here. Arabic-Indic digits proper are asserted on `ar-EG` below.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import i18n, { setLanguage } from "@myne/i18n";
import { RecoveryGrid } from "../../src/components";
import { PhraseEntryGrid } from "../../src/components/inputs";
import { formatNumber } from "../../src/lib/format-number";

const WORDS = Array.from({ length: 24 }, (_, i) => `word${i + 1}`);
/** Three words typed, so the count reads 3 of 24. */
const THREE = [...WORDS.slice(0, 3), ...Array(21).fill("")];

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage("en");
});

function renderCounter(cells: string[]): string {
  render(
    <PhraseEntryGrid
      cells={cells}
      onCells={() => {}}
      testIdPrefix="k19.phrase"
      cellLabel={(index) => `word ${index + 1}`}
      layout="field"
    />,
  );
  return screen.getByTestId("k19.phrase-count").textContent ?? "";
}

describe("locale numerals (K19)", () => {
  it("writes an Arabic count in Arabic-Indic digits", () => {
    // U+0663 and U+0662/U+0664, not "3" and "24".
    expect(formatNumber(3, "ar-EG")).toBe("\u0663");
    expect(formatNumber(24, "ar-EG")).toBe("\u0662\u0664");
  });

  it("counts the phrase in the active locale's digits", async () => {
    expect(renderCounter(THREE)).toBe("3 of 24 words");
    cleanup();
    // `setLanguage`, not `changeLanguage`: every catalog but English is a lazy
    // chunk, so the bundle has to be installed before the switch.
    await expect(setLanguage("fa")).resolves.toBe(true);
    // ۳ از ۲۴ کلمه: the same numbers, in the locale's own numerals.
    expect(renderCounter(THREE)).toBe("\u06F3 \u0627\u0632 \u06F2\u06F4 \u06A9\u0644\u0645\u0647");
  });

  it("leaves the numbered cells in ASCII, inside their left-to-right run", async () => {
    await expect(setLanguage("fa")).resolves.toBe(true);
    render(<RecoveryGrid words={WORDS} />);
    const grid = screen.getByTestId("recovery-grid");
    expect(grid.getAttribute("dir")).toBe("ltr");
    const indices = Array.from(grid.children).map(
      (cell) => cell.firstElementChild?.textContent ?? "",
    );
    expect(indices.slice(0, 3)).toEqual(["1", "2", "3"]);
    // The same locale, one element over, DOES format: the ASCII above is this
    // grid's decision, not the formatter quietly doing nothing.
    expect(formatNumber(24)).toBe("\u06F2\u06F4");
  });
});
