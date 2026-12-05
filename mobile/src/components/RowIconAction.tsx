// A row's trailing action: a glyph, 36 wide by 44 tall, with no word on it.
//
// Moved out of `AttachmentsSheet` (2026-12-05) when the memory sheet needed the
// same control and the alternative was a second copy of this geometry. The size is
// the touch floor in height and one step narrower in width, so a row can carry
// three of them without the title losing its line.
//
// `label` is not decoration: an icon-only control has no text for a screen reader
// and no text for a tooltip, so it carries both `aria-label` and `title`. Callers
// pass the action's own name ("Move", "Rename", "Delete"), never the file's.
import { Icon, type IconName } from "./Icon";

export function RowIconAction({
  icon,
  label,
  onClick,
  danger = false,
  testId,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
  danger?: boolean;
  testId?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid={testId}
      style={{
        width: 36,
        height: 44,
        border: "none",
        background: "transparent",
        color: danger ? "var(--danger)" : "var(--fg-2)",
        cursor: "pointer",
        padding: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Icon name={icon} size={20} />
    </button>
  );
}
