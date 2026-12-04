import type { CSSProperties } from "react";

/**
 * A square icon button: equal padding on both axes, so it reads as a control
 * rather than as a wide rectangle with a glyph in it.
 *
 * The `Button` primitive is content-width by design — a 52pt pill whose padding
 * is horizontal, sized for a word. An icon-only action inherits that geometry and
 * comes out wider than it is tall with the touch floor doing the height, which is
 * the rectangular look the owner reported on the AI header and sidebar
 * (2026-12-04: "şu butonların x ve y paddingleri eşit değil ve o yüzden
 * dikdörtgen gibi duruyor"). These two constants are the fixed geometry: a square
 * with NO horizontal padding, so the glyph is centred in both axes.
 *
 * 44 is the platform touch floor (`--m-touch`); 40 is the composer's own size,
 * because it sits in a bar whose height is one line of text.
 */
export const SQUARE_ICON_BUTTON: CSSProperties = {
  width: "var(--m-touch)",
  height: "var(--m-touch)",
  minHeight: "var(--m-touch)",
  padding: 0,
  flexShrink: 0,
};

/** The composer's variant: same square, one line tall. */
export const SQUARE_ICON_BUTTON_SM: CSSProperties = {
  ...SQUARE_ICON_BUTTON,
  width: 40,
  height: 40,
  minHeight: 40,
};
