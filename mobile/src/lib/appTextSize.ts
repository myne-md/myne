// App-wide chrome text scale from the `editor_text_size` preset; sm/md keep 100%
// so the 16px control floor and iOS focus-zoom guard stay intact.
const APP_TEXT_PERCENT: Record<string, number> = {
  sm: 100,
  md: 100,
  lg: 115,
  xl: 130,
};

/** CSS `-webkit-text-size-adjust` percentage for a stored text-size preset. */
export function appTextSizePercent(preset: string | null | undefined): number {
  return APP_TEXT_PERCENT[preset ?? "md"] ?? 100;
}

/** Apply the preset to the document root; returns the cleanup that restores it. */
export function applyAppTextSize(root: HTMLElement, preset: string | null | undefined): () => void {
  const style = root.style;
  const previous = style.getPropertyValue("-webkit-text-size-adjust");
  style.setProperty("-webkit-text-size-adjust", `${appTextSizePercent(preset)}%`);
  return () => {
    if (previous) style.setProperty("-webkit-text-size-adjust", previous);
    else style.removeProperty("-webkit-text-size-adjust");
  };
}
