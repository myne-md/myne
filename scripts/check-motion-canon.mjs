#!/usr/bin/env node
// Guard: the motion canon, mechanised (epic myne-md/myne#772; the normative
// statement is `PRODUCT.md` principle 4 + `decisions/ui/0632`).
//
// The failure this prevents: `0615` splits motion into a restrained default and
// an opt-in expressive tier, and a split held by intention alone regresses to
// whatever the last author felt like. Every rule below is invisible to the
// compiler, to eslint and to every test in this tree — a pulsing badge, an
// `ease-in` entrance and a 600ms hover all typecheck, render, and pass.
//
// The four rules, and why each is a rule rather than a preference:
//
//   1. `ease-in` as an entering/exiting curve. It is slow where the user is
//      watching hardest — the first frames — so the element reads as late even
//      when the duration is right. Measured at ZERO across every shared tree
//      when this guard landed, so it starts as a hard gate rather than a
//      ratchet: there is no debt to grandfather.
//
//   2. `infinite` outside a NAMED allowlist. This is principle 4's surviving
//      clause and the one the amendment deliberately did not widen: a repeal
//      broad enough to license a decorative loop is broad enough to license the
//      pulsing sync badge the principle was written against. Two kinds are
//      admitted and they are listed one by one, with the reason, below.
//
//   3. A raw duration literal above the 300ms UI ceiling. `--duration-slower`
//      (380ms) is the exemption and is a TOKEN precisely so that using it is a
//      visible act a reviewer can question, where `620ms` inline is not.
//
//   4. A transition on a layout-triggering property. `height`, `width`, `top`,
//      `left`, `margin` and `padding` lay out and paint on every frame;
//      `transform` and `opacity` are compositor-only. This is the rule that
//      turns a smooth animation on the maintainer's laptop into a stuttering
//      one on a five-year-old phone, and nothing else in the tree measures it.
//
//   5. A self-rescheduling `requestAnimationFrame` loop. Rule 2 catches the CSS
//      `animation: … infinite`; the same thing written in JavaScript is how the
//      most expensive animations here are actually driven.
//
//   6. **A raw duration, curve or easing keyword.** The rule that makes the
//      vocabulary hold, and the one that was missing: rule 3 catches only what is
//      above the 300ms ceiling, so everything below it was invisible to every gate
//      in this tree. That is how the tree accumulated 90ms, 100ms and 140ms
//      transitions, a whole foreign curve family in `mobile/src`, and bare `ease`
//      in the shared `editor/` package that ships to all three clients
//      (myne-md/myne#732). It reads a declaration, an imperative
//      `el.style.transition = …` and the `CSSProperties["transition"] = …`
//      annotation form, because all three appear in this tree.
//
// Scope is the shared-tree roster (`scripts/lib/shared-roots.mjs`), imported
// rather than copied — a private copy is how `check-prefs-nonce.mjs` came to
// print `ok` over a whole client it had never read.
//
// VERIFYING THIS GUARD MEANS BREAKING IT. Each rule's fixture lives in
// `tests/scripts/motionCanon.test.ts`, which injects the exact defect and
// asserts this file names it, and the declaration READER has fixtures there of
// its own, because the two ways it has gone silently blind (an inline style's
// quoted value, a value starting on the line AFTER the colon) were both found
// by injection rather than by running it. The second direction matters as much
// as the first: rule 6's arrival changed what three older fixtures meant, and
// they were re-pointed at tokens rather than loosened, so each still proves its
// OWN rule fires. A guard that has never failed is untested.
//
// Run by hand:   node scripts/check-motion-canon.mjs
// Wired into:    lefthook `pre-commit`, CI `pnpm-build`.

import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";

import { presentSharedRoots } from "./lib/shared-roots.mjs";

/**
 * The tree to scan. Defaults to the repository; `MYNE_GUARD_ROOT` overrides it,
 * which is the seam `tests/scripts/motionCanon.test.ts` points at a throwaway
 * tree so a fixture is invisible to every other guard spec scanning the real
 * roots in a parallel worker. A missing shared root under the override still
 * fails by name (see `presentSharedRoots`), so the seam cannot silently narrow
 * the walk.
 */
const ROOT =
  process.env.MYNE_GUARD_ROOT !== undefined
    ? `${process.env.MYNE_GUARD_ROOT}/`
    : new URL("..", import.meta.url).pathname;

/**
 * Animations permitted to run `infinite`, by keyframe name, each with the
 * reason it is not decoration.
 *
 * Compared BOTH ways: an entry whose animation no longer exists fails as stale,
 * so this list cannot outlive the thing it excuses. That direction is the one
 * nobody thinks to check, and it is how an allowlist quietly becomes a licence
 * for a name somebody reuses later.
 */
const INFINITE_ALLOWLIST = new Map([
  [
    "myne-spinner-rotate",
    "The <Spinner> primitive. Indeterminate progress: the motion IS the message, " +
      "and MYND-630 records that freezing it reads as hung rather than as calm.",
  ],
  [
    "cm-attachment-progress-indeterminate",
    "The attachment upload/download bar. A sweeping accent segment reporting that " +
      "work is in flight — indeterminate progress, not decoration.",
  ],
  [
    "myne-skeleton-sweep",
    "The loading skeleton's shimmer. Indeterminate progress in the same sense as the " +
      "three below: it reports that work is in flight and STOPS when the work does, " +
      "because the element is replaced by the content it was standing in for. Carries " +
      "data-motion=\"essential\", so reduced motion slows it rather than freezing a grey " +
      "box the user has no way to interpret.",
  ],
  [
    "myne-working-wave",
    "The agent run's status line while a run works (myne-md/myne#848). " +
      "Indeterminate progress: a long run streams nothing back, so this line is the " +
      "only thing on screen saying work is happening, and a still label reads as " +
      "hung rather than as calm. Carries data-motion=\"essential\" so reduced motion " +
      "slows it rather than freezing it.",
  ],
  [
    "cm-attachment-transcript-pulse",
    "The transcription busy meter. Same class as the two above; it animates " +
      "transform (not height, since myne-md/myne#773) and carries data-motion=\"essential\".",
  ],
  [
    "myne-update-progress-sweep",
    "The updating screen's indeterminate bar (myne-md/myne#1020). Determinate " +
      "whenever the host reported a Content-Length, and this shape only when it did " +
      "not, which leaves no denominator to measure against. A bar frozen at 0% for a " +
      "multi-minute download reads as hung, which is MYND-630's argument one " +
      "indicator over. Carries data-motion=\"essential\", so reduced motion slows the " +
      "sweep rather than freezing it.",
  ],
]);

/**
 * One-shot animations permitted to run past the 300ms ceiling, keyed by
 * `<relative path>:<keyframe name>`, each with the reason.
 *
 * Deliberately NOT a place to park debt: an entry here says "this duration is
 * correct", not "we have not got to it yet". A slow transition that somebody
 * means to fix belongs in the issue that will fix it, because an excuse written
 * into a guard outlives every intention to remove it.
 */
const DURATION_EXEMPT = new Map([
  [
    "src/styles/tokens.css:settings-search-flash",
    "A locate flash, not a transition: Settings search scrolls a matched row into " +
      "view and flashes it so the eye can find where it landed. The duration has to " +
      "outlast the saccade to the target plus a beat to register it, which is why it " +
      "is ~4x a UI transition. It fires once, on an explicit user search, and its " +
      "reduced-motion arm removes it entirely rather than slowing it.",
  ],
]);

/**
 * Files permitted to run a CONTINUOUS `requestAnimationFrame` loop, each with
 * the reason it is not decoration.
 *
 * Rule 2 catches a CSS `animation: … infinite`. It cannot see a rAF loop, which
 * is the same thing written in JavaScript and is how the most expensive
 * animations in this tree are actually driven — so the canon's claim that no
 * unnamed loop survives was true of stylesheets and false of the code, until
 * this list existed.
 *
 * Compared both ways: an entry whose file no longer loops fails as stale.
 */
const RAF_LOOP_ALLOWLIST = new Map([
  [
    "src/notes/components/PaneView.tsx",
    "Scroll restoration after a pane swap: it waits for the editor's height to settle " +
      "across two equal frames, then applies and RETURNS. A 90-frame budget bounds the " +
      "case that never settles (a short note in a filling body), so it terminates either " +
      "way — a bounded computation being watched, not an animation.",
  ],
  [
    "mobile/src/app/flows/EditorFlow.tsx",
    "Focus-on-create after the promoted title field lands (myne-md/myne#653): it waits " +
      "for the shared `@myne/editor` Properties widget to build the title field, focuses " +
      "it and RETURNS. A 30-frame budget bounds the case where the widget never appears, " +
      "after which it falls back to the editor view, so it terminates either way — a " +
      "bounded computation being watched, not an animation.",
  ],
  [
    "src/notes/components/useDragAutoScroll.ts",
    "Drag auto-scroll: it runs only for the duration of a drag gesture and is cancelled " +
      "by `stop`, which is wired to `dragend` and `drop` on the window as well as to " +
      "unmount. Bounded by a gesture the user is actively performing, which is the " +
      "clearest case of motion the user is driving rather than motion playing at them.",
  ],
  [
    "editor/src/host/notes/GraphCanvas.tsx",
    "The knowledge-graph force simulation. It runs while the layout is settling and stops " +
      "itself when it does (decisions/ui/0600) — a bounded computation being drawn, " +
      "not an animation being looped.",
  ],
]);

/** Properties whose transition lays out and paints on every frame. */
const LAYOUT_PROPS = [
  "height",
  "width",
  "top",
  "left",
  "right",
  "bottom",
  "margin",
  "padding",
];

/**
 * Sites where a layout-property transition is a deliberate, reasoned choice.
 * Key is `<relative path>:<property>`; the value is the reason.
 *
 * What this rule is really hunting is the HOT case — a property written many
 * times a second, where laying out the row on each write is the difference
 * between smooth on a laptop and stuttering on an old phone. It found exactly
 * one when it landed, and it was the worst one available: the voice-recording
 * waveform, whose `setLevel` runs at audio rate across every bar in the meter
 * (now `transform: scaleY`, myne-md/myne#773).
 *
 * Everything below is the COLD case: a value written a handful of times over a
 * whole interaction, where the layout cost is real but unmeasurable, and where
 * the transform rewrite would cost something visible. Each says which.
 *
 * The guard still asks the question at every site, which is the point — a new
 * `transition: width` has to be argued for rather than merely typed — and a
 * stale entry fails, so an exemption cannot outlive the line it excuses.
 */
const LAYOUT_EXEMPT = new Map([
  [
    "src/components/attachments/AttachmentSyncProgress.tsx:width",
    "A determinate progress fill, advanced from IO callbacks a few times a second " +
      "rather than per frame. `transform: scaleX` is the usual rewrite and is not free " +
      "here: the bar is pill-radiused, and scaling a pill horizontally stretches its " +
      "end caps into ellipses.",
  ],
  [
    "src/components/export/VaultExportModal.tsx:width",
    "Determinate export progress, same shape and same pill-radius caveat as the " +
      "attachment bar above. Advanced once per exported note, not per frame.",
  ],
  [
    "src/notes/import/ObsidianImportModal.tsx:width",
    "Determinate import progress, same shape as the two above. It also has an " +
      "indeterminate `preparing` state pinned at 30%, which is a single width change " +
      "rather than an animation.",
  ],
  [
    "src/components/primitives/ResizeHandle.tsx:width",
    "The handle's grab bar thickens on hover/drag. It is 2-4px wide, so `scaleX` from " +
      "such a small base visibly softens the edge, and the transition fires once per " +
      "pointer-enter rather than continuously.",
  ],
  [
    "client-core/src/components.css:width",
    "The Segmented selection fill, which grows or shrinks between segments of " +
      "different widths. Its `left` travel is already a `transform: translateX`, " +
      "measured in the component; `width` is the one value a stylesheet cannot " +
      "know, so a `scaleX` rewrite is not a stylesheet change: it moves a " +
      "scale RATIO (and a base width to divide by) into the same measurement " +
      "path myne-md/myne#727 had to fix for this exact primitive, whose thumb " +
      "went zero-width in a pane that mounted hidden. Fires once per selection, " +
      "not per frame.",
  ],
  [
    "src/screens/Editor.tsx:width",
    "The desktop sidebar collapse, the mobile twin of `EditorFlow.tsx:width` below " +
      "and the same argument: the editor beside it must REFLOW into the reclaimed " +
      "space, and a translated sidebar would slide over the editor instead of " +
      "pushing it. Fires once per collapse toggle, and `resizing` turns the " +
      "transition off entirely while the user is dragging the divider. It was " +
      "invisible to this guard until myne-md/myne#868 put the value on one line, " +
      "which is why the exemption lands with a formatting change.",
  ],
  [
    "mobile/src/app/flows/EditorFlow.tsx:width",
    "The sidebar collapse (248px <-> 0). This is the case a transform genuinely cannot " +
      "express: the editor beside it must REFLOW into the reclaimed space, and a " +
      "translated sidebar would slide over or under the editor instead of pushing it. " +
      "Fires once per collapse toggle. Covers both the outer width animation and the " +
      "inner pane's matching one, which must stay in lockstep or the divider detaches " +
      "from the edge mid-travel.",
  ],
  [
    "mobile/src/app/flows/SettingsSheet.tsx:height",
    "The settings sheet's panel swap. Two panels have different heights and the sheet is " +
      "a fixed-height surface, so the flip has to change the box to keep the footer in " +
      "place; a `scaleY` would stretch the panel's text and its scrollbar along with it. " +
      "Written imperatively (`el.style.transition`), which is why this entry only became " +
      "necessary when rule 4 learned to read an assignment as well as a declaration. " +
      "Fires once per panel change, not per frame.",
  ],
]);

const SCAN_EXT = new Set([".ts", ".tsx", ".css"]);

/**
 * Strip comments so prose about a rule never trips the rule — while PRESERVING
 * the line count, which is not a detail. Replacing a block comment with a
 * single space collapses it, and every line number after it in the file shifts
 * up by however many lines that comment was. The first version of this guard
 * did exactly that and reported four findings at four line numbers, none of
 * which pointed at the code it had found: in a repo whose comment blocks
 * routinely run twenty lines, the offsets were enormous. A guard that names the
 * wrong line sends the reader to innocent code and costs more than saying
 * nothing.
 */
function scrub(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/**
 * Read a file that may vanish between the walk and the read.
 *
 * The walk collects paths and the reads happen afterwards, so anything that
 * writes or deletes in the tree meanwhile — a build, a formatter, another
 * process — can make `readFileSync` throw ENOENT and take the whole guard down
 * with a stack trace instead of a verdict. A guard that crashes is worse than
 * one that fails: the failure at least says what is wrong.
 *
 * Found by this guard's own spec, which writes fixtures into the real tree
 * while a sibling spec does the same in a parallel worker.
 */
function readOrSkip(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

async function walk(dir, out) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) await walk(full, out);
    else if (SCAN_EXT.has(e.name.slice(e.name.lastIndexOf(".")))) {
      // Test files are skipped: a fixture asserting a violation is not one.
      if (/\.(test|spec)\.[tj]sx?$/.test(e.name)) continue;
      out.push(full);
    }
  }
  return out;
}

/**
 * Blank out every `@media (prefers-reduced-motion: reduce) { … }` block,
 * preserving line count (see {@link scrub}). Brace-counting rather than a
 * regex, because these blocks nest rule bodies inside them.
 */
function maskReducedMotionBlocks(src) {
  const open = /@media[^{]*prefers-reduced-motion[^{]*\{/g;
  let out = src;
  let m;
  while ((m = open.exec(out)) !== null) {
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < out.length && depth > 0) {
      if (out[i] === "{") depth++;
      else if (out[i] === "}") depth--;
      i++;
    }
    const start = m.index;
    const blanked = out.slice(start, i).replace(/[^\n]/g, " ");
    out = out.slice(0, start) + blanked + out.slice(i);
    open.lastIndex = i;
  }
  return out;
}


/**
 * Read the VALUE of a `transition:` / `animation:` declaration starting just
 * after its colon, in either syntax this repo writes motion in.
 *
 * This exists because the first version of the guard used one character class
 * (`[^;"'`\n]*`) for both, and a class that excludes quotes stops dead at the
 * opening quote of `{ transition: "opacity 620ms ease" }`. The captured value
 * was therefore EMPTY for every inline style object in the tree — which is how
 * most of this codebase writes motion — so rules 3 and 4 were scanning CSS
 * files only while the success line claimed eight shared trees. Injection
 * caught it; running the guard never would have, because a guard reading an
 * empty string finds nothing wrong with it.
 *
 * The SAME empty-value hole had a second door, and this is the one that stayed
 * open (myne-md/myne#868): skipping ` `/`\t` but not the newline meant
 * `transition:\n    "…"`, the shape a formatter produces whenever the value is
 * long enough to wrap, read as empty too. Rules 2, 3 and 4 were therefore blind
 * to every wrapped declaration in the tree (13 sites under `.ts`/`.tsx` plus the
 * CSS sheets). Both the quoted and the unquoted branch now skip ALL whitespace,
 * newlines included, before the value.
 *
 * The unquoted branch stops at the declaration's own end, and where that end is
 * depends on the syntax. The boundary is a judgement rather than a parse: in
 * JS/TS a value on the next line is USUALLY the sibling property that follows
 * it, while in a `.css` file it is a continuation of the SAME declaration, which
 * there ends at `;` or `}`. So a JS/TS read stops at the newline and a `.css`
 * read runs to the real terminator. Reading past that boundary charges this
 * declaration for whatever the next line holds, a false positive rather than a
 * miss, and `tests/scripts/motionCanon.test.ts` pins the boundary for that
 * reason.
 *
 * One JS/TS shape stays out of reach, and it is the price of that boundary: an
 * unquoted expression SPLIT ACROSS lines is read as its first line only, so rule
 * 4 cannot see the property it names. `src/screens/Editor.tsx`'s sidebar
 * collapse was written that way and its `width` transition was invisible until
 * myne-md/myne#868; it now writes the expression on one line, which is the only
 * reliable fix, because a regex cannot know where a JS expression ends.
 *
 * CSS:  `transition: opacity 200ms ease;`   -> ends at `;` or `}`.
 * JS:   `transition: "opacity 200ms ease",` -> ends at the matching quote, so a
 *       trailing `, nextProp: 400` cannot be swallowed and reported as part of
 *       this declaration.
 */
function declValue(src, start, isCss = false) {
  let i = start;
  while (i < src.length && /\s/.test(src[i])) i++;
  const q = src[i];
  if (q === '"' || q === "'" || q === "`") {
    const end = src.indexOf(q, i + 1);
    return end === -1 ? "" : src.slice(i + 1, end);
  }
  let end = i;
  const stops = isCss ? ";}" : ";}\n";
  while (end < src.length && !stops.includes(src[end])) end++;
  return src.slice(i, end);
}

/**
 * Tokens in an `animation` shorthand that are NOT the keyframe name: the
 * iteration/timing/direction/fill/play-state keywords. Durations and
 * `steps(…)`/`cubic-bezier(…)`/`var(…)` are stripped before splitting.
 */
const ANIM_KEYWORDS = new Set([
  "infinite",
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "none",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "initial",
  "inherit",
  "unset",
  "revert",
]);

/**
 * The keyframe names in one `animation` declaration, in any shorthand order.
 *
 * The first version of rule 2 matched the NAME POSITIONALLY (`animation:
 * <ident> … infinite`), so a duration-first shorthand such as `animation: 1s
 * infinite pulse`, which is exactly how a hand-written loop is usually spelled,
 * was never flagged: the regex required a letter where `1s` sits. Injection is
 * what found it. This strips every token that is not a custom-ident and returns
 * what remains, so order stops mattering.
 */
function animationNames(decl) {
  return decl.split(",").flatMap((part) =>
    part
      // Function-like tokens (steps(2, start), cubic-bezier(…), var(…)) are not
      // names, and splitting them on punctuation would mint a fake one.
      .replace(/[A-Za-z-]+\([^)]*\)/g, " ")
      .replace(/\b\d+(?:\.\d+)?m?s\b/g, " ")
      .split(/\s+/)
      .map((t) => t.replace(/[^A-Za-z0-9_-]/g, ""))
      .filter((t) => t.length > 0 && !/^\d/.test(t) && !ANIM_KEYWORDS.has(t)),
  );
}

const findings = [];
const seenInfinite = new Set();
const usedDurationExempt = new Set();
const usedLayoutExempt = new Set();
const seenRafLoop = new Set();

const { present, missing } = presentSharedRoots(ROOT);
if (missing.length > 0) {
  console.error(
    `motion-canon: shared root(s) on the roster but absent from this checkout: ${missing.join(", ")}\n` +
      "  That is a broken checkout, not a smaller walk. Refusing to report ok over a tree I could not read.",
  );
  process.exit(1);
}

for (const root of present) {
  const files = await walk(join(ROOT, root), []);
  for (const file of files) {
    const rel = relative(ROOT, file);
    const raw = readOrSkip(file);
    if (raw === null) continue;
    const src = scrub(raw);
    // A `.css` value has no sibling property to swallow, so its unquoted read
    // can run to the declaration's real terminator (see `declValue`).
    const isCss = rel.endsWith(".css");

    // -- Rule 1: ease-in as a curve -----------------------------------------
    // `(?!-out)` is the whole subtlety: `ease-in-out` is a legitimate curve for
    // a looping indicator that returns to where it started.
    for (const m of src.matchAll(/\bease-in\b(?!-out)/g)) {
      findings.push({
        rel,
        rule: "ease-in",
        detail:
          "`ease-in` on a UI entrance or exit. It is slowest in the first frames, " +
          "which is exactly when the user is watching, so the element reads as late. " +
          "Use `--ease-out`, `--ease-standard` or `--ease-emphasized`.",
        line: lineOf(src, m.index),
      });
    }

    // -- Rule 2: infinite outside the allowlist -----------------------------
    // Declaration-based rather than name-position-based, so the shorthand's
    // token ORDER does not decide whether a loop is seen (see `animationNames`).
    const flaggedInfinite = new Set();
    for (const m of src.matchAll(/\banimation(?:-name)?\s*:/g)) {
      const decl = declValue(src, m.index + m[0].length, isCss);
      if (!/\binfinite\b/.test(decl)) continue;
      for (const name of animationNames(decl)) {
        seenInfinite.add(name);
        if (!INFINITE_ALLOWLIST.has(name)) {
          // Rule 3 skips this declaration: a non-allowlisted loop is already one
          // finding, and reporting its period as a second "over the ceiling"
          // sends the reader to fix a duration on an animation that should not
          // exist.
          flaggedInfinite.add(name);
          findings.push({
            rel,
            rule: "infinite",
            detail:
              `\`${name}\` loops forever and is not on the allowlist in this guard. ` +
              "PRODUCT.md principle 4 admits no pulsing state indicator, no marching ants " +
              "and no looping decoration, in EITHER motion tier. If this reports work in " +
              "flight it is indeterminate progress: add it to INFINITE_ALLOWLIST with the " +
              "reason, and give the element `data-motion=\"essential\"` so reduced motion " +
              "slows it rather than freezing it (MYND-630).",
            line: lineOf(src, m.index),
          });
        }
      }
    }

    // -- Rule 3: a raw duration above the 300ms ceiling ---------------------
    // A `prefers-reduced-motion` block is masked out first, and that is a
    // correctness fix rather than a convenience. Durations inside one are
    // SLOW-DOWNS — MYND-630's 1600ms spinner and the 2.4s progress sweep exist
    // precisely so state-carrying motion stays legible without flickering. They
    // are the canon being kept, so flagging them had the guard pointing at its
    // own rule as a violation of itself.
    const noReduced = maskReducedMotionBlocks(src);
    // Only inside an `animation`/`transition` declaration; a `setTimeout(600)`
    // is not motion. An allowlisted infinite animation states its own period
    // (a 2.4s sweep is a slow sweep, not a slow transition), so those lines are
    // exempt by construction.
    for (const m of noReduced.matchAll(
      /\b(?:transition|animation)(?:-duration)?\s*:/g,
    )) {
      const decl = declValue(noReduced, m.index + m[0].length, isCss);
      if ([...INFINITE_ALLOWLIST.keys()].some((n) => decl.includes(n))) continue;
      if ([...flaggedInfinite].some((n) => decl.includes(n))) continue;
      const exemptKey = [...DURATION_EXEMPT.keys()].find(
        (k) => k.startsWith(`${rel}:`) && decl.includes(k.slice(rel.length + 1)),
      );
      if (exemptKey !== undefined) {
        usedDurationExempt.add(exemptKey);
        continue;
      }
      for (const d of decl.matchAll(/(\d+(?:\.\d+)?)m?s\b/g)) {
        const ms = d[0].endsWith("ms") ? parseFloat(d[1]) : parseFloat(d[1]) * 1000;
        if (ms > 300) {
          findings.push({
            rel,
            rule: "duration",
            detail:
              `${d[0]} exceeds the 300ms UI ceiling. If this is a large surface or a ` +
              "shared-element travel, use `var(--duration-slower)` (380ms) — it is a " +
              "token so that reaching for it is a visible act. Anything longer needs a " +
              "reason in `decisions/ui/`.",
            line: lineOf(src, m.index),
          });
        }
      }
    }

    // -- Rule 5: a self-rescheduling requestAnimationFrame loop -------------
    // The tell is a rAF whose callback re-schedules ITSELF: the call sits
    // INSIDE the scheduled function's own body. That last clause is the whole
    // rule and the first version of it was missing — it only checked that the
    // function was declared earlier in the file, which made every
    // schedule-once-from-a-handler shape a false positive. Two shipped
    // examples: `image-zoom-controller.ts`'s `render`, which sets `raf = 0` and
    // returns, scheduled from a separate `schedule()`; and `widgets.ts`'s
    // `paint`, scheduled from a pointermove handler. Both are one-shot
    // coalescers, the opposite of a loop, and a guard that flags them teaches
    // people to allowlist reflexively.
    const rafLoopsHere = new Set();
    for (const m of src.matchAll(/requestAnimationFrame\(\s*([A-Za-z_$][\w$]*)\s*\)/g)) {
      const fn = m[1];
      const decl = new RegExp(
        `(?:function\\s+${fn}\\s*\\(|(?:const|let|var)\\s+${fn}\\s*(?::[^=]*)?=)`,
      ).exec(src);
      if (decl === null) continue;
      const open = src.indexOf("{", decl.index);
      if (open === -1) continue;
      // Brace-match the body so "inside" means inside, not merely after.
      let depth = 1;
      let i = open + 1;
      while (i < src.length && depth > 0) {
        if (src[i] === "{") depth++;
        else if (src[i] === "}") depth--;
        i++;
      }
      if (m.index < open || m.index > i) continue;
      if (rafLoopsHere.has(fn)) continue; // one finding per function, not per call
      rafLoopsHere.add(fn);
      seenRafLoop.add(rel);
      if (RAF_LOOP_ALLOWLIST.has(rel)) continue;
      findings.push({
        rel,
        rule: "raf-loop",
        detail:
          `\`${fn}\` re-schedules itself through requestAnimationFrame — a continuous ` +
          "loop, which PRODUCT.md principle 4 forbids as decoration in either motion tier. " +
          "If it reports work in flight, or stops itself when a bounded computation or a " +
          "gesture ends, add it to RAF_LOOP_ALLOWLIST with the reason — and make sure it " +
          "pauses on document.hidden and off-screen and does not loop under " +
          "prefers-reduced-motion (decisions/ui/0632).",
        line: lineOf(src, m.index),
      });
    }

    // -- Rule 4: transitioning a layout property ----------------------------
    // The window also reads an ASSIGNMENT. `el.style.transition = "height …"` is
    // how a FLIP is written and is exactly the shape this rule hunts, but the
    // first version matched only a `transition:` declaration, so the one
    // imperative site in the tree was invisible to it. Closing that is what
    // surfaced `SettingsSheet.tsx`, whose exemption says why it is legitimate.
    for (const m of src.matchAll(
      /\btransition(?:-property)?\s*:|\.style\s*\.\s*transition(?:Property)?\s*=|\[\s*["']transition(?:Property)?["']\s*\]\s*=/g,
    )) {
      const decl = declValue(src, m.index + m[0].length, isCss);
      for (const prop of LAYOUT_PROPS) {
        const re = new RegExp(`(^|[\\s,"'\`])${prop}(\\s|,|$)`);
        if (!re.test(decl)) continue;
        if (LAYOUT_EXEMPT.has(`${rel}:${prop}`)) {
          usedLayoutExempt.add(`${rel}:${prop}`);
          continue;
        }
        findings.push({
          rel,
          rule: "layout-property",
          detail:
            `transitions \`${prop}\`, which lays out and paints every frame. Use ` +
            "`transform` (translate/scale) or `opacity`, which the compositor can run " +
            "off the main thread. Where the surrounding rows genuinely must move and " +
            "there is no transform equivalent, record it in LAYOUT_EXEMPT with the reason.",
          line: lineOf(src, m.index),
        });
      }
    }

    // -- Rule 6: a raw duration, curve or easing keyword --------------------
    // The rule that makes the vocabulary hold. Everything below the 300ms
    // ceiling was invisible to every gate in this tree, which is how it
    // accumulated 90ms, 100ms and 140ms transitions, a whole foreign curve family
    // in `mobile/src`, and bare `ease` in the shared `editor/` package that ships
    // to all three clients. Rule 3 catches only the over-ceiling case, so the
    // common shape was the ungated one.
    //
    // Scoped deliberately, in three ways:
    //   - `noReduced`, so a `prefers-reduced-motion` block's SLOW-DOWNS (1600ms,
    //     2.4s) are not flagged. They are the canon being kept.
    //   - Token references are stripped before the search, so only what carries a
    //     literal is reported, and `var(--x, 200ms)` is a stated fallback.
    //   - An allowlisted infinite animation is skipped: a LOOP's period is not the
    //     interaction scale (it is routinely longer than any transition token) and
    //     its symmetric curve is part of the definition the allowlist admitted by
    //     name. `ease-in` is left to rule 1 so one defect gets one message.
    for (const m of noReduced.matchAll(
      /\b(?:transition|animation)(?:-duration|-timing-function)?\s*:|\.style\s*\.\s*(?:transition|animation)(?:Duration|TimingFunction)?\s*=|\[\s*["'](?:transition|animation)(?:Duration|TimingFunction)?["']\s*\]\s*=/g,
    )) {
      const decl = declValue(noReduced, m.index + m[0].length);
      // A FEATURE QUERY is not a declaration: `@supports (transition-timing-
      // function: linear(0, 1))` guards the `--ease-spring` upgrade and would
      // otherwise read as a curve literal.
      const lineStart = noReduced.lastIndexOf("\n", m.index) + 1;
      if (/@(?:supports|media|container)\b/.test(noReduced.slice(lineStart, m.index))) continue;
      if ([...INFINITE_ALLOWLIST.keys()].some((n) => decl.includes(n))) continue;
      if ([...flaggedInfinite].some((n) => decl.includes(n))) continue;
      // A reasoned over-ceiling exemption excuses its whole declaration, so rule 3
      // and rule 6 do not both report the same line.
      const durationExempt = [...DURATION_EXEMPT.keys()].find(
        (k) => k.startsWith(`${rel}:`) && decl.includes(k.slice(rel.length + 1)),
      );
      if (durationExempt !== undefined) {
        usedDurationExempt.add(durationExempt);
        continue;
      }
      const bare = decl.replace(/var\([^)]*\)/g, " ");

      const duration = /\b\d+(?:\.\d+)?m?s\b/.exec(bare);
      if (duration !== null) {
        // Above the ceiling is rule 3's, and it says something more specific
        // (which token to reach for). One defect, one message.
        const ms = duration[0].endsWith("ms")
          ? Number.parseFloat(duration[0])
          : Number.parseFloat(duration[0]) * 1000;
        if (ms > 300) continue;
        findings.push({
          rel,
          rule: "literal-duration",
          detail:
            `\`${duration[0]}\` is a duration written out rather than named. A literal ` +
            "cannot be retuned centrally and cannot be found by anyone looking for it. " +
            "Use `var(--duration-instant|fast|base|slow)` for the restrained tier, or " +
            "`var(--duration-slower)` for the one named ceiling-breaker; the scale is " +
            "declared in `client-core/src/tokens.css`.",
          line: lineOf(noReduced, m.index),
        });
        continue;
      }

      if (/cubic-bezier\(|linear\(|steps\(/.test(bare)) {
        findings.push({
          rel,
          rule: "literal-curve",
          detail:
            "A curve written out rather than named. Use `var(--ease-standard)` for an " +
            "entrance or a standard transition, `var(--ease-out)` for an exit, or " +
            "`var(--ease-emphasized)` on the expressive tier. A copied curve is usually " +
            "`--ease-standard` typed out by hand, which no reader looking for the token " +
            "will ever find.",
          line: lineOf(noReduced, m.index),
        });
        continue;
      }

      const keyword = /\b(?:linear|ease-in-out|ease-out|ease|step-start|step-end)\b(?!-)/.exec(bare);
      if (keyword !== null) {
        findings.push({
          rel,
          rule: "literal-easing",
          detail:
            `\`${keyword[0]}\` is a bare easing keyword, and written as \`ease\` it is the ` +
            "CSS-initial ease-in-out. Name the curve: `var(--ease-standard)` or " +
            "`var(--ease-out)`.",
          line: lineOf(noReduced, m.index),
        });
      }
    }
  }
}

// -- Stale allowlist entries -------------------------------------------------
for (const [name, reason] of INFINITE_ALLOWLIST) {
  if (!seenInfinite.has(name)) {
    findings.push({
      rel: "scripts/check-motion-canon.mjs",
      rule: "stale-allowlist",
      detail:
        `INFINITE_ALLOWLIST excuses \`${name}\`, which no longer runs infinite anywhere ` +
        `in the scanned trees. Remove the entry — an allowlist that outlives what it ` +
        `excused is a licence waiting for somebody to reuse the name. (Reason on file: ${reason})`,
      line: 0,
    });
  }
}

for (const [key, reason] of DURATION_EXEMPT) {
  if (!usedDurationExempt.has(key)) {
    findings.push({
      rel: "scripts/check-motion-canon.mjs",
      rule: "stale-exempt",
      detail:
        `DURATION_EXEMPT excuses \`${key}\`, which no longer exceeds the ceiling (or ` +
        `no longer exists). Remove the entry, for the reason the infinite allowlist ` +
        `states: an excuse that outlives what it excused is a licence nobody audited. ` +
        `(Reason on file: ${reason})`,
      line: 0,
    });
  }
}

for (const [rel, reason] of RAF_LOOP_ALLOWLIST) {
  if (!seenRafLoop.has(rel)) {
    findings.push({
      rel: "scripts/check-motion-canon.mjs",
      rule: "stale-allowlist",
      detail:
        `RAF_LOOP_ALLOWLIST excuses \`${rel}\`, which no longer runs a self-rescheduling ` +
        `requestAnimationFrame loop (or no longer exists). Remove the entry. ` +
        `(Reason on file: ${reason})`,
      line: 0,
    });
  }
}

for (const [key, reason] of LAYOUT_EXEMPT) {
  if (!usedLayoutExempt.has(key)) {
    findings.push({
      rel: "scripts/check-motion-canon.mjs",
      rule: "stale-exempt",
      detail:
        `LAYOUT_EXEMPT excuses \`${key}\`, which no longer transitions that property ` +
        `(or no longer exists). Remove the entry. This arm was itself missing until an ` +
        `injection went looking for it, while the list's own doc already claimed a stale ` +
        `entry would fail — which is the shape of every exemption that quietly becomes a ` +
        `licence. (Reason on file: ${reason})`,
      line: 0,
    });
  }
}

function lineOf(src, index) {
  return src.slice(0, index).split("\n").length;
}

if (findings.length > 0) {
  console.error("motion-canon: the canon is not being kept.\n");
  for (const f of findings) {
    console.error(`  ${f.rel}:${f.line}  [${f.rule}]`);
    console.error(`      ${f.detail}\n`);
  }
  console.error(
    "  Normative: PRODUCT.md principle 4 and decisions/ui/0632.\n" +
      "  These are not style preferences; each one is a defect a user can feel.\n",
  );
  process.exit(1);
}

console.error(
  `motion-canon: ok (${present.length} shared tree(s); ` +
    `${INFINITE_ALLOWLIST.size} reasoned infinite animation(s), ` +
    `${RAF_LOOP_ALLOWLIST.size} reasoned rAF loop(s))`,
);
