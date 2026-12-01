import { useEffect, useState } from "react";
import type { ThemeName } from "./PlatformContext";

/**
 * Theme application — the canonical mechanism (tokens.css): a `data-theme`
 * attribute on <html>. Light is the bare-:root default (no attribute = follow
 * the OS via prefers-color-scheme); "dark"/"amoled" are explicit overrides.
 *
 * The CHOICE is a vault preference (`vault.prefs.theme`, `null` meaning system);
 * what this module does is paint it. The one thing that is device-local is
 * {@link THEME_STORAGE_KEY}, a cache the boot path reads before the vault is
 * open, so a phone comes back in the appearance it was left in instead of
 * flashing the OS default. The unlock stage rewrites that cache from the
 * preference, so a stale copy cannot outlive the next unlock.
 */

export const THEMES: ThemeName[] = ["light", "dark", "amoled"];

/** "Follow the OS" plus the three palettes the phone paints. */
export type ThemeChoice = "system" | ThemeName;

/**
 * The boot cache's key: the pre-unlock paint's only source, and a MIRROR of the
 * vault preference once one is readable.
 */
export const THEME_STORAGE_KEY = "myne.theme";

/** The vault's `theme` pref as a choice: `null` is the protocol's word for system. */
export function themeChoiceOf(theme: ThemeName | null): ThemeChoice {
  return theme ?? "system";
}

/** Paint a choice. `system` removes the attribute, which is what "follow the OS" is. */
export function applyThemeChoice(choice: ThemeChoice): void {
  if (choice === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    applyTheme(choice);
  }
}

export function applyTheme(theme: ThemeName): void {
  document.documentElement.setAttribute("data-theme", theme);
}

export function useTheme(initial: ThemeName = "light") {
  const [theme, setTheme] = useState<ThemeName>(initial);
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);
  return { theme, setTheme };
}
