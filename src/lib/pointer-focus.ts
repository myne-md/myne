// A pointer press on an already keyboard-focused control leaves the global
// `:focus-visible` ring behind because the control keeps focus while the
// browser's modality switches to pointer. Blurring first lets the browser run
// its normal mousedown focus without a ring, while text-entry controls keep
// focus and caret.

const TEXT_ENTRY_INPUT_TYPES = new Set([
  "text",
  "search",
  "email",
  "password",
  "url",
  "tel",
  "number",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

/** True for controls where a pointer press must preserve caret and selection. */
function isTextEntryControl(el: HTMLElement): boolean {
  if (el.tagName.toLowerCase() === "textarea") return true;
  if (el.isContentEditable) return true;
  const editable = el.getAttribute("contenteditable");
  if (editable !== null && editable.toLowerCase() !== "false") return true;
  if (el.tagName.toLowerCase() === "input") {
    const type = (el as HTMLInputElement).type || "text";
    return TEXT_ENTRY_INPUT_TYPES.has(type.toLowerCase());
  }
  return false;
}

function isFocusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * Clear a keyboard focus ring when a pointer presses the focused control.
 * Returns the cleanup that removes the listener.
 */
export function installPointerFocusRelease(doc: Document = document): () => void {
  const win = doc.defaultView;
  const onPointerDown = (event: Event): void => {
    const active = doc.activeElement;
    if (!win || !(active instanceof win.HTMLElement)) return;
    if (isTextEntryControl(active)) return;
    if (!isFocusVisible(active)) return;
    const target = event.target;
    if (!(target instanceof win.Node)) return;
    if (target !== active && !active.contains(target)) return;
    active.blur();
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  return () => doc.removeEventListener("pointerdown", onPointerDown, true);
}
