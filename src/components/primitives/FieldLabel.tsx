// The two label treatments a form or a settings panel needs: a small uppercase
// caption over a control (`FieldLabel`) and a small uppercase heading over a group
// of controls (`SectionLabel`). Both are the canon's `.t-eyebrow` type ramp
// (`docs/design/colors_and_type.css`) — 11px, semibold, caps tracking, `fg-3` — and
// this file is the ONE place either is defined (myne-md/myne#995).
//
// # Why it is here rather than in either client
//
// `FieldLabel` was defined eleven times under `mobile/src` and `SectionLabel` eight:
// the same `<div>`, the same four type values, written out per screen. Every copy
// differed in the one thing a copy-paste changes first — prop order, a margin, the
// colour token it picked — so no text comparison groups them and nothing measured
// them. `mobile/src` cannot import from `src/` by default (a build-time alias per
// shared module is what crosses that line), which is the honest reason the copies
// existed: the shared owner had nowhere to live. This file is that owner, and the
// two mobile build configs plus `mobile/tsconfig.json` alias `@myne/field-label`.
//
// # The type values are the CANON's, not the copies'
//
// Every mobile copy said `fontSize: 12` and `letterSpacing: "0.06em"`. The canon's
// `.t-eyebrow` says `--text-xs` (11px) and `--tracking-caps` (0.08em); the canon
// is explicit and the copies were written from memory, so the labels move to the
// token ramp. A visible one-pixel change on nineteen surfaces, stated here rather
// than discovered in a screenshot diff.
//
// `--line-3` was used as the SECTION heading's colour in five of the six copies;
// it is the disabled-CONTROL grey (`#a3a29c`, documented in
// `client-core/src/tokens.css`), so both labels read the canon's `--fg-3`, with
// `tone="danger"` for the one section that destroys something.
//
// # Layout stays the caller's, because it is not type
//
// Margins and the heading's card inset (`padding: 0 4px 8px`) differed per copy
// and belong to a specific card, so they are props: `mt`, `padded` and `style`.
// Deliberately NOT re-spaced here: that is a refactor nobody can review.

import type { CSSProperties, ReactNode } from "react";

const EYEBROW: CSSProperties = {
  // Explicit, because an inline `<label>` would re-flow every existing surface.
  display: "block",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-xs)",
  lineHeight: "var(--leading-normal)",
  fontWeight: "var(--weight-semibold)",
  letterSpacing: "var(--tracking-caps)",
  textTransform: "uppercase",
  color: "var(--fg-3)",
};

const SECTION_INSET = "0 var(--space-1) var(--space-2)";

type FieldLabelBase = {
  children: ReactNode;
  /** Top margin in px, for a caption that does not sit under the previous field. */
  mt?: number;
  /** Caller overrides, applied last so a surface can adjust one label without a fork. */
  style?: CSSProperties;
};

/**
 * A caption over a control, or over a group of them.
 *
 * `htmlFor` is what makes it a REAL `<label>`, which names the control it points
 * at; as a `<div>` it looks like a label and is announced as nothing (defect
 * K22: twenty-nine mobile fields were in that state). The props are a union so
 * the pair cannot be half-done. The other arm is not dead: a `<label>` can only
 * name a labelable element, so a caption over a group of cells
 * (`PhraseEntryGrid`) or over a row that names itself with `aria-labelledby`
 * stays a `<div>`, and `group: true` is where that choice is stated.
 */
export type FieldLabelProps = FieldLabelBase &
  (
    | { id: string; htmlFor: string; group?: never }
    | { id: string; htmlFor?: never; group: true }
    | { id?: undefined; htmlFor?: never; group?: never }
  );

export function FieldLabel(props: FieldLabelProps) {
  const { children, mt, style } = props;
  const shared = { ...EYEBROW, marginTop: mt, marginBottom: "var(--space-2)", ...style };
  if (props.htmlFor !== undefined) {
    return (
      <label id={props.id} htmlFor={props.htmlFor} style={shared}>
        {children}
      </label>
    );
  }
  // No `htmlFor`: a caption the caller's `aria-labelledby` points at.
  return (
    <div id={props.id} style={shared}>
      {children}
    </div>
  );
}

/**
 * A heading over a group of related controls, with the card inset that four of the
 * six former copies drew. `padded={false}` is for a heading that already sits inside
 * a padded card (`mobile/src/screens/organize`, `mobile/src/screens/system`).
 */
export function SectionLabel({
  children,
  id,
  tone = "muted",
  mt = 18,
  padded = true,
  style,
}: {
  children: ReactNode;
  id?: string;
  /** `danger` for the section that destroys a vault; the type ramp is identical. */
  tone?: "muted" | "danger";
  /** Top margin in px. 18 is what five of the six former copies defaulted to. */
  mt?: number;
  /** Draw the card's horizontal inset (`0 4px 8px`). Off inside an already-padded card. */
  padded?: boolean;
  style?: CSSProperties;
}) {
  return (
    <div
      id={id}
      style={{
        ...EYEBROW,
        color: tone === "danger" ? "var(--danger)" : "var(--fg-3)",
        marginTop: mt,
        ...(padded ? { padding: SECTION_INSET } : {}),
        ...style,
      }}
    >
      {children}
    </div>
  );
}
