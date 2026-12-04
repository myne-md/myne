// The editor's single `@codemirror/autocomplete` config. CM's `override` field
// is per-config, so two separate `autocompletion({override})` calls would clobber
// each other — every override source lives in ONE config here: emoji `:` and
// inline-tag `#`. (Hand-rolled floating menus — slash `/`, wikilink `[[`,
// template `{{` — are ViewPlugins composed separately and don't use this.)

import { autocompletion } from "@codemirror/autocomplete";
import { type Extension } from "@codemirror/state";
import { emojiCompletionSource } from "./emoji-complete";
import { tagCompletionSource } from "./tag-complete";

/** The autocompletion config, as DATA so a test can read it without a view. */
export function completionConfig(opts?: { aboveCursor?: boolean }): Parameters<typeof autocompletion>[0] {
  return {
    override: [emojiCompletionSource, tagCompletionSource],
    activateOnTyping: true,
    icons: false,
    // Mobile only (myne-md/myne#123 H2). CM's default tooltip places the list
    // BELOW the cursor in LAYOUT viewport coordinates, which under Android's
    // edge-to-edge window is the full screen: with the keyboard up the tag list
    // was measured at y 1661-1824 while the keyboard started at y 1490, so the
    // whole list sat under the keys. `aboveCursor` is CM's own option for it, so
    // the desktop keeps its default placement bit for bit.
    aboveCursor: opts?.aboveCursor ?? false,
  };
}

export function completionExtension(opts?: { aboveCursor?: boolean }): Extension {
  return autocompletion(completionConfig(opts));
}
