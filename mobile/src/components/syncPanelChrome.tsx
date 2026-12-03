// Mobile Sync settings: the shared chrome every SY panel draws with — the
// settings-card geometry and the field/notice styles (MYND-459).
//
// Split out of `SyncSettingsPanels.tsx` (audit 8.1 #22) with the panels.

import { type CSSProperties, type ReactNode } from "react";
import { tappable } from "../app/a11y/tappable";

// ── Shared panel primitives (settings-card geometry) ─────────────────────────

export const rowLabel: CSSProperties = { fontSize: 16, color: "var(--fg-1)" };
export function Group({ children }: { children: ReactNode }) {
  return (
    <div style={{ border: "1px solid var(--line-1)", borderRadius: 10, overflow: "hidden", background: "var(--bg-1)" }}>
      {children}
    </div>
  );
}

export function Row({
  children,
  first = false,
  onClick,
  testId,
}: {
  children: ReactNode;
  first?: boolean;
  onClick?: () => void;
  testId?: string;
}) {
  return (
    <div
      // A control only when it does something (myne#728), the same shape the
      // Settings sheet's own Row uses.
      {...(tappable({ onActivate: onClick }) ?? {})}
      data-testid={testId}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        padding: "13px 14px",
        borderTop: first ? undefined : "1px solid var(--line-1)",
        cursor: onClick ? "pointer" : undefined,
      }}
    >
      {children}
    </div>
  );
}

export const INPUT_STYLE: CSSProperties = {
  width: "100%",
  height: 50,
  border: "1px solid var(--line-2)",
  borderRadius: 6,
  background: "var(--bg-1)",
  padding: "0 14px",
  fontSize: 16,
  color: "var(--fg-1)",
  outline: "none",
  boxSizing: "border-box",
};

export function primaryBtn(disabled: boolean): CSSProperties {
  return {
    width: "100%",
    height: 50,
    border: "none",
    borderRadius: 8,
    background: disabled ? "var(--bg-3)" : "var(--accent)",
    color: disabled ? "var(--fg-3)" : "var(--accent-on)",
    fontFamily: "var(--font-sans)",
    fontSize: 16,
    fontWeight: 600,
    cursor: disabled ? "not-allowed" : "pointer",
  };
}

export const HELP: CSSProperties = { marginTop: 14, fontSize: 13, lineHeight: 1.5, color: "var(--fg-3)" };
export const NOTICE: CSSProperties = { marginTop: 14, fontSize: 14, lineHeight: 1.55, color: "var(--fg-2)" };
