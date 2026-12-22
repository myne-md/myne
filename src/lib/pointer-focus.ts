// Pointer presses leave a keyboard `:focus-visible` ring on a control that
// already had focus. Mark the root's input modality instead of touching focus,
// so blur-handler controls keep their click target and text-entry controls keep
// their caret and selection.

/** Switch the root between pointer and keyboard input modality. */
export function installPointerFocusRelease(doc: Document = document): () => void {
  const root = doc.documentElement;
  const onPointerDown = (): void => {
    root.dataset.inputModality = "pointer";
  };
  const onKeyDown = (): void => {
    delete root.dataset.inputModality;
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("keydown", onKeyDown, true);
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("keydown", onKeyDown, true);
    delete root.dataset.inputModality;
  };
}
