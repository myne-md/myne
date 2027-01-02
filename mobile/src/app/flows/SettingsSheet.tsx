import { type ChangeEvent, type CSSProperties, type KeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { motionDurationMs, motionEasing } from "@myne/client-core/motion";
import { formatPersonAccountNumber } from "@myne/client-core/person-account";
import { useTranslation } from "react-i18next";
import { strengthLevel } from "../../lib/password-strength";
import { crashRecordClear, crashRecordState, type CrashState } from "../../lib/crashRecord";
import type { TFunction } from "i18next";
import { syncStatusView } from "@myne/sync-status-view";
import { DiagnosticsBlock } from "../../components/DiagnosticsBlock";
import { setLanguage } from "@myne/i18n";
import { SUPPORTED_LANGUAGES, SUPPORTED_CODES, type LanguageCode } from "@myne/i18n/config";
import { personAccountNumber } from "../../lib/personAccount";
import { listVaults } from "../../lib/vault-list";
import { writeText } from "../../lib/clipboardTransport";
import { Sheet, SheetHeader, Banner, Button, Icon, InfoNote, Toast, StrengthMeter, Switch, Segmented, Spinner, ThemeChiplet, FolderGlyph, MyneMark, VaultMark } from "../../components";
import { ActionRow } from "./editor/sheets/ActionRow";
import { remindersReachTheOs } from "../../lib/reminders";
import { spellCheckingAvailable } from "../../lib/spellSupport";
import { FOLDER_ICON_NAMES } from "@myne/decorations/folderIcons";
import {
  SyncHubPanel,
  SyncEndpointPanel,
  SyncEnrollPanel,
  SyncDevicesPanel,
  SyncMembersPanel,
} from "../../components";
import { ExactAlarmBlock, ReminderSwitchBlock } from "../../components";
import { HideVaultNamesBlock, MemberUnlockBlock } from "../../components";
import { PeriodicNotesBlock } from "../../components";
import { AiExcludedFoldersBlock } from "../../components";
import { AiLimitsBlock } from "../../components";

/** Minimum PIN length: the Rust `pin::MIN_PIN_LEN`, and the desktop panel's constant. */
const MIN_PIN_LEN = 6;
import { AttachmentOcrBlock } from "../../components";
import { AiConsentScreen } from "../../components";
import { AI_TRUST_INVARIANT } from "../../lib/load-bearing-copy";
import { MemorySection } from "./MemorySection";
import {
  THEME_STORAGE_KEY,
  applyThemeChoice,
  themeChoiceOf,
  type ThemeChoice,
} from "../../formfactor/theme";
import { HAS_TAURI } from "../../lib/app-window";
import { isRtl } from "../../lib/util";
import { changePassword } from "../../lib/vault-change-password";
import { deleteVault } from "../../lib/vault-delete";
import {
  quickUnlockStatus,
  quickUnlockSetupPin,
  quickUnlockSetupBiometric,
  quickUnlockDisable,
  type QuickUnlockStatus,
} from "../../lib/quick-unlock";
import { usePlatform } from "../../formfactor/PlatformContext";
import { vaultExportMarkdown, defaultExportDestination } from "../../lib/export";
import { shareFile } from "../../lib/share";
import { useSyncStatus, type SyncStatus } from "../../lib/use-sync-status";
import { listCustomThemes, type CustomThemeEntry } from "../../lib/themes";
import { applyCustomTheme, clearCustomTheme, hasCustomTheme } from "../../lib/customTheme";
import { ioBanner } from "../../lib/io-banner";
import { usePrefs } from "../../lib/use-prefs";
import { LEGAL_LINKS, legalUrl } from "@myne/legal-urls";
import { openUrl } from "../../lib/open-url";
import { vaultDisplayLabel } from "../../lib/vault-label";
import {
  setTheme as persistTheme,
  setShowNoteTimestamps,
  setEditorTextSize,
  setEditorFontFamily,
  setEditorLineSpacing,
  setEditorDefaultViewMode,
  setEditorLineNumbers,
  setEditorFocusTypewriter,
  setEditorFocusDimInactive,
  setSpellEnabled,
  setArchiveDisabled,
  setScreenCaptureProtection,
  setTranscriptionEnabled,
  setAttachmentCompressionEnabled,
  setAutoLockTimeout,
  setVaultLabel,
  setVaultIcon,
  setEditorToolbarOrder,
  setEditorToolbarHidden,
  setCustomTheme,
  type PrefsView,
  setReminderHorizonDays,
  setReminderShowText,
  setRemindersEnabled,
  setDateFormat,
  setTimeFormat,
  setTimezone,
  // AI (myne-md/myne#456). `aiProviderHasKey` is the odd one: a READ that
  // answers a boolean, so the key itself never needs a getter.
  aiProviderHasKey,
  setAiEnabled,
  setAiProvider,
  setAiProviderConsent,
  setAiProviderKey,
  setAiProviderModel,
} from "../../lib/prefs";
import {
  DATE_FORMATS,
  TIME_FORMATS,
  asDateFormat,
  asTimeFormat,
  formatCivilDate,
  type DateFormat,
  type TimeFormat,
} from "@myne/editor/host/lib/datetimeFormat";
import { useDateTimeDisplay } from "@myne/editor/host/lib/useDateTimeDisplay";
import { deviceZone, zoneChoices, zoneLabel } from "@myne/time-zones";
import {
  listProviderModels,
  loadCustomProvider,
  saveCustomProviderUrl,
  saveCustomProviderKey,
  saveCustomProviderModel,
  saveCustomProviderConsent,
  customUrlRejectionOf,
  customProviderKeyRejected,
  type CustomProviderView,
  type CustomUrlRejection,
} from "../../lib/ai";
import { consentIsDeviceScoped, providerLabelOf } from "@myne/copy";
import { formatBarLabelKey, resolveFormatBarOrder } from "../../lib/formatBarItems";
import type { VaultChangePasswordError } from "../../types/vault-change-password-error";
import type { VaultId } from "../../lib/stage";
import { useMemberVault } from "../../hooks/useMemberVault";
import { MEMBER_VAULT_REMOVAL_DISCLOSURE } from "../../lib/load-bearing-copy";
import { tappable } from "../a11y/tappable";
import { FieldLabel, SectionLabel } from "@myne/field-label";

/**
 * Settings sheet — the wired counterpart to the static workspace `11 · Settings`
 * + `settings/` ST screens, rendered as a bottom <Sheet> over the editor.
 *
 * Theme (System/Light/Dark/AMOLED) is a VAULT preference — `vault.prefs.theme`,
 * `null` meaning system — painted onto the `data-theme` attribute. The device
 * also keeps a copy under {@link THEME_STORAGE_KEY}, but that copy exists only so
 * the boot path can paint before the vault is open: the unlock stage rewrites it
 * from the preference, so the preference is the source and the cache is the
 * mirror. Change-password + Delete-vault + Lock are the real wired actions. All
 * three password fields are component-local and wiped on every exit path + on
 * unmount per the secret-handling discipline.
 */

// ── Theme preference (vault-backed, with a device cache for the boot paint) ──

const THEME_CHOICES: { key: ThemeChoice; labelKey: string }[] = [
  { key: "system", labelKey: "settings.appearance.theme.system" },
  { key: "light", labelKey: "settings.appearance.theme.light" },
  { key: "dark", labelKey: "settings.appearance.theme.dark" },
  { key: "amoled", labelKey: "settings.appearance.theme.amoled" },
];

function isThemeChoice(v: string | null): v is ThemeChoice {
  return v === "system" || v === "light" || v === "dark" || v === "amoled";
}

/** Read the persisted theme choice (default "system") and apply it. Called on
 *  editor mount so a returning session respects the saved appearance.
 *
 *  A custom theme supersedes the built-in choice, and the unlock path paints it
 *  BEFORE this runs (MYND-598 task 5) — so re-asserting `data-theme` here would
 *  hand a built-in rule the specificity contest on every token the palette does
 *  not define, seconds after the palette deliberately dropped that attribute.
 *  When a palette is live this is a no-op; picking a built-in theme in Settings
 *  clears the palette first (`pickTheme`), so that path still lands here. */
export function applyStoredTheme(): void {
  if (hasCustomTheme()) return;
  if (typeof localStorage === "undefined") return;
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  applyThemeChoice(isThemeChoice(stored) ? stored : "system");
}

function readStoredChoice(): ThemeChoice {
  if (typeof localStorage === "undefined") return "system";
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  return isThemeChoice(stored) ? stored : "system";
}

// ── Shared presentational bits (mirror the ST grouped-list geometry) ─────────

const rowLabel: CSSProperties = { fontSize: 16, color: "var(--fg-1)" };
/** A row's current answer, on the trailing edge before its chevron. */
const rowValue: CSSProperties = {
  fontSize: 16,
  color: "var(--fg-3)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  maxWidth: "55%",
};
/** The vertical stack a category panel's body sits in.
 *
 *  Hoisted from four inline copies (myne-md/myne#456): the AI panel would have
 *  been a fifth, and `scripts/check-token-adoption.mjs` counts hardcoded visual
 *  values per file with a ratchet that may shrink and never grow. One constant
 *  turns an addition into a reduction.
 */
const PANEL_STACK: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 10,
  marginTop: 4,
};
/** A helper line under a group or a field. See {@link PanelHint}. */
const HINT_STYLE: CSSProperties = {
  marginTop: 2,
  fontSize: 13,
  lineHeight: 1.5,
  color: "var(--fg-3)",
};

/** The info trigger's row, in the footnote's place (myne-md/myne#960). */
const DELETE_KEYCHAIN_NOTE_ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  marginTop: "var(--space-1)",
};

/** The member-removal panel's eyebrow and disclosure — the member arm of the
 *  destructive panel. Hoisted and token-bound (myne#394) so a custom theme
 *  reaches them and the panel cannot re-grow an inline literal. */
const MEMBER_REMOVE_EYEBROW_STYLE: CSSProperties = {
  marginBottom: "var(--space-2)",
  fontSize: "var(--text-xs)",
  fontWeight: "var(--weight-semibold)",
  letterSpacing: "var(--tracking-caps)",
  textTransform: "uppercase",
  color: "var(--danger)",
};

const MEMBER_REMOVE_DISCLOSURE_STYLE: CSSProperties = {
  margin: "0 0 var(--space-4)",
  fontSize: "var(--text-sm)",
  lineHeight: 1.5,
  color: "var(--fg-2)",
};

/** The Appearance/Editor panel card — a labelled block that owns its own padding,
 *  as opposed to `Group`, which is the flush-edged container for `Row` lists. */
const INTRO_STACK: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  justifyContent: "space-between",
  gap: "var(--space-4)",
  minHeight: "60vh",
};

const INTRO_TITLE: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-xl)",
  fontWeight: "var(--weight-semibold)",
  color: "var(--fg-1)",
};

const INTRO_BODY: CSSProperties = {
  margin: 0,
  fontSize: "var(--text-md)",
  lineHeight: "var(--leading-relaxed)",
  color: "var(--fg-2)",
};

/** Pinned to the bottom of the sheet's own scroll, so the two answers never
 *  scroll away from the question they answer. */
const STICKY_FOOTER: CSSProperties = {
  position: "sticky",
  bottom: 0,
  display: "flex",
  gap: "var(--space-2)",
  paddingTop: "var(--space-3)",
  paddingBottom: "var(--space-1)",
  background: "var(--bg-1)",
  borderTop: "1px solid var(--line-1)",
};

const KEY_ROW: CSSProperties = {
  padding: "var(--space-3) var(--space-4)",
};

const CARD_STYLE: CSSProperties = {
  padding: "12px 14px",
  border: "1px solid var(--line-1)",
  borderRadius: 10,
  background: "var(--bg-1)",
};

function Group({ children }: { children: ReactNode }) {
  return (
    <div style={{ border: "1px solid var(--line-1)", borderRadius: 10, overflow: "hidden", background: "var(--bg-1)" }}>
      {children}
    </div>
  );
}

function Row({
  children,
  first = false,
  onClick,
  testId,
  expanded,
}: {
  children: ReactNode;
  first?: boolean;
  onClick?: () => void;
  testId?: string;
  /** A row that reveals a group below it states whether that group is open. */
  expanded?: boolean;
}) {
  return (
    <div
      // A row is a real control only when it DOES something (myne#728, task
      // 16). `tappable` returns null without an `onActivate`, so a static row
      // carries no role at all rather than announcing a button that is inert.
      {...(tappable({ onActivate: onClick, expanded }) ?? {})}
      data-expanded={expanded === undefined ? undefined : expanded ? "true" : "false"}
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

function RowChevron() {
  return (
    <svg width="8" height="13" viewBox="0 0 8 14" style={{ flex: "none" }}>
      <path d="M1 1l6 6-6 6" stroke="var(--line-2)" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function formatCrashDate(epochSeconds: number, language: string): string | null {
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return null;
  return new Intl.DateTimeFormat(language, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(epochSeconds * 1000));
}

function CrashRecordRow({
  onToast,
  onOpenDiagnostics,
}: {
  onToast: (message: string) => void;
  onOpenDiagnostics: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [record, setRecord] = useState<CrashState | null | "failed" | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void crashRecordState()
      .then((state) => {
        if (!cancelled) setRecord(state);
      })
      .catch(() => {
        if (!cancelled) setRecord("failed");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (record === undefined) return null;

  if (record === "failed") {
    return (
      <Group>
        <Row first testId="settings.about.crash-record-read-failed">
          <div style={{ display: "flex", flexDirection: "column" }}>
            <span style={rowLabel}>{t("settings.about.crashRecordLabel")}</span>
            <span style={HINT_STYLE}>{t("settings.about.crashRecordReadFailed")}</span>
          </div>
        </Row>
      </Group>
    );
  }

  if (record === null) return null;

  const date =
    formatCrashDate(record.at_epoch_seconds, i18n.language) ??
    t("settings.about.crashRecordDateUnknown");

  return (
    <Group>
      <Row first onClick={onOpenDiagnostics} testId="settings.about.crash-record-row">
        <div style={{ display: "flex", flexDirection: "column" }}>
          <span style={rowLabel}>{t("settings.about.crashRecordLabel")}</span>
          <span style={HINT_STYLE} data-testid="settings.about.crash-record-helper">
            {t("settings.about.crashRecordHelper", { date })}
          </span>
        </div>
        <Button
          variant="secondary"
          full={false}
          data-testid="settings.about.crash-record-clear"
          onClick={(event) => {
            event.stopPropagation();
            void crashRecordClear()
              .then(() => setRecord(null))
              .catch(() => onToast(t("settings.about.crashRecordClearFailed")));
          }}
        >
          {t("settings.about.crashRecordClear")}
        </Button>
      </Row>
    </Group>
  );
}

/* Vault-icon picker grid (vault-icons). Geometry deliberately mirrors the
   folder-icon picker in `DecorationSheet` so the app's two icon grids read as
   one system; the objects are copied rather than imported so a settings panel
   never reaches into an editor sheet. */
const ICON_GRID_STYLE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(6, 1fr)",
  gap: 6,
};

const ICON_BTN_STYLE: CSSProperties = {
  width: "100%",
  aspectRatio: "1 / 1",
  padding: 0,
  borderRadius: 10,
  border: "1px solid transparent",
  cursor: "pointer",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "transparent",
  color: "var(--fg-2)",
};

/** Real text/password input styled to the design Field geometry. */
function SheetInput({
  value,
  onChange,
  onBlur,
  onKeyDown,
  ariaLabel,
  describedBy,
  type = "text",
  placeholder,
  autoFocus = false,
  mono = false,
  inputMode,
  testId,
}: {
  value: string;
  onChange: (v: string) => void;
  /** Commit point for a field whose value is validated rather than free text.
   *  Optional, so every existing caller is unchanged. */
  onBlur?: () => void;
  /** The SECOND commit point such a field needs. Blur alone is not enough on
   *  Android, where the hardware back button dismisses a sheet without ever
   *  blurring the focused input. Optional, same reason as `onBlur`. */
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  type?: "text" | "password";
  placeholder?: string;
  autoFocus?: boolean;
  mono?: boolean;
  inputMode?: "numeric";
  testId?: string;
  /** Accessible NAME. A sibling `<div>` label carries no `for`, so a field
   *  without this has none at all. */
  ariaLabel?: string;
  /** Id of the element carrying this field's helper or error text. */
  describedBy?: string;
}) {
  return (
    <input
      type={type}
      value={value}
      placeholder={placeholder}
      autoFocus={autoFocus}
      inputMode={inputMode}
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      data-testid={testId}
      aria-label={ariaLabel}
      aria-describedby={describedBy}
      style={{
        width: "100%",
        height: 50,
        border: "1px solid var(--line-2)",
        borderRadius: 6,
        background: "var(--bg-1)",
        padding: "0 14px",
        fontFamily: mono ? "var(--font-mono)" : "var(--font-sans)",
        fontSize: 16,
        color: "var(--fg-1)",
        outline: "none",
        boxSizing: "border-box",
      }}
    />
  );
}

/** A labeled full-width segmented control, styled to the settings card. */
function SegmentBlock<T extends string | number>({
  label,
  options,
  labels,
  value,
  onPick,
  testId,
}: {
  label: string;
  options: readonly T[];
  labels: string[];
  value: T;
  onPick: (v: T) => void;
  testId?: string;
}) {
  const active = Math.max(0, options.indexOf(value));
  return (
    <div style={CARD_STYLE}>
      <div style={BLOCK_LABEL_STYLE}>{label}</div>
      <Segmented
        options={labels}
        active={active}
        onChange={(i: number) => onPick(options[i])}
        ariaLabel={label}
        testIdPrefix={testId}
        optionValues={options.map(String)}
      />
    </div>
  );
}

/**
 * The same card with a native `<select>` instead of a segmented control.
 *
 * **Which of the two a setting gets is decided by option COUNT, not by taste**:
 * `docs/design/README.md` puts two-to-four on Segmented and five-to-twelve on a
 * Select. Five equal-width segments inside a card about 358 px wide leaves each
 * one around 68 px, which is narrower than the shortest date sample it would
 * have to show. The date format has exactly five, which is what this block was
 * extracted for (myne-md/myne#609); the desktop twin is now also a Select for
 * that row (myne-md/myne#668), and its dialog is wide enough for one.
 *
 * Extracted rather than written a second time: `LanguageBlock` already held one
 * of these inline, hardcoding eight visual values that no custom theme could
 * reach. Both now bind to tokens through this one control.
 */
function SelectBlock<T extends string>({
  label,
  options,
  labels,
  value,
  onPick,
  helper,
  testId,
}: {
  label: string;
  options: readonly T[];
  labels: string[];
  value: T;
  onPick: (v: T) => void;
  helper?: string;
  testId: string;
}) {
  return (
    <div style={CARD_STYLE}>
      <div style={BLOCK_LABEL_STYLE}>{label}</div>
      <select
        value={value}
        onChange={(e) => onPick(e.currentTarget.value as T)}
        aria-label={label}
        data-testid={testId}
        style={SELECT_STYLE}
      >
        {options.map((o, i) => (
          <option key={o} value={o}>
            {labels[i]}
          </option>
        ))}
      </select>
      {helper === undefined ? null : <div style={SELECT_HELPER_STYLE}>{helper}</div>}
    </div>
  );
}

/** Bound to tokens rather than the eight literals `LanguageBlock` carried
 *  inline, because a literal in an inline style outranks every stylesheet and is
 *  permanently unreachable to a custom theme. */
const SELECT_STYLE: CSSProperties = {
  width: "100%",
  height: 44,
  border: "1px solid var(--line-2)",
  borderRadius: "var(--radius-2)",
  background: "var(--bg-1)",
  padding: "0 var(--space-3)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--text-md)",
  color: "var(--fg-1)",
  cursor: "pointer",
  appearance: "none",
  WebkitAppearance: "none",
};

/** The id the zone field's `aria-describedby` points at, so the helper line
 *  and the refusal message are part of the field's description. */
const ZONE_HELP_ID = "settings-datetime-zone-help";

const SELECT_HELPER_STYLE: CSSProperties = {
  marginTop: "var(--space-2)",
  fontSize: "var(--text-xs)",
  color: "var(--fg-3)",
  lineHeight: 1.4,
};

/** The label above a full-width control inside a settings card. Extracted from
 *  {@link SegmentBlock} when a second card needed the identical heading, rather
 *  than copied: two hand-written copies of one heading is how two settings rows
 *  end up a pixel apart. Bound to tokens, since a literal in an inline style
 *  outranks every stylesheet and is unreachable to any custom theme. */
const BLOCK_LABEL_STYLE: CSSProperties = {
  fontSize: "var(--text-md)",
  marginBottom: "var(--space-2)",
  color: "var(--fg-1)",
};


/**
 * Settings → Editor date & time (myne#279, reached mobile in myne-md/myne#609).
 *
 * Three rows over `date_format` / `time_format` / `timezone`, deliberately the
 * desktop's own copy keys (`settings.dateTime.*`), which are already translated
 * into all 31 catalogs. A second set of strings for the same three settings is
 * two things to keep in step and one of them would drift on the first copy edit.
 *
 * Each vocabulary is CLOSED, the same reasoning that keeps the recurrence
 * vocabulary closed: a free-text pattern string is a mini-language to validate,
 * localize and round-trip, for a setting most people set once.
 *
 * The date options carry a WORKED EXAMPLE rather than a name, because what the
 * output looks like is the entire question the setting answers. The sample is
 * rendered through the same formatter the chips and rows use, so the preview
 * cannot disagree with the result.
 *
 * The timezone row is worth reading twice, because what it does is narrower
 * than it looks and because it is the one of the three a computer's choice never
 * overwrites here. `date_format` and `time_format` are shared scalar-LWW and
 * arrive by sync from whichever device set them last; `timezone` is device-local
 * by an explicit decision, since the right zone is a property of where a device
 * IS, so a phone that travels and a computer that does not should not have to
 * agree.
 *
 * Be exact about what device-local buys, because the looser claim was written
 * here first: it is a MERGE classification (`PrefClass::DeviceLocal`,
 * sync-protocol.md 10.2), not a transmission one. The display zone never enters
 * a `.myn` file, but it DOES live in the encrypted `vault.prefs` blob, which is
 * pushed and pulled like every other prefs field; what device-local means is
 * that the local value survives the merge, and 10.2.1 has a newly enrolled
 * device adopt it as a starting default.
 *
 * It decides what counts as "today" and how a real instant prints. A TASK time
 * written in a note is never converted: 09:00 reads 09:00 everywhere. A timed
 * event carries its own IANA `timezone` on the note, and converting that
 * instant for display waits until the zone is threaded into the host row and
 * the pane; this release draws the stored wall clock.
 */
function DateTimeBlock({
  dateFormat,
  timeFormat,
  timezone,
  onDate,
  onTime,
  onZone,
}: {
  dateFormat: DateFormat;
  timeFormat: TimeFormat;
  timezone: string;
  /** All three take the STORED shape, not the control's: `null` is "no explicit
   *  choice", which is what the blob omits. The mapping lives here rather than
   *  at the call site, where it was written four times and had to agree; `onZone`
   *  already had this contract and the other two now match it. */
  onDate: (v: DateFormat | null) => void;
  onTime: (v: TimeFormat | null) => void;
  /** @param onFailed run when the write is rejected, so this block can put the
   *   stored zone back into its own text state. The two above need none: they
   *   render straight off the prop. */
  onZone: (v: string | null, onFailed: () => void) => void;
}) {
  const { t } = useTranslation();
  const display = useDateTimeDisplay();
  // A fixed sample, so every option is compared on the same date rather than on
  // whatever today happens to be.
  const SAMPLE_DATE = "2026-08-01";
  // The picker's own state, and nothing else. `timezone` is the stored value and
  // the list renders straight off it, so there is no draft to mirror and no
  // refusal to report: every entry the list can send is a zone this runtime can
  // already format in, which is what removed the old free-text validation.
  const [zoneOpen, setZoneOpen] = useState(false);
  const [zoneQuery, setZoneQuery] = useState("");
  const [zoneFailed, setZoneFailed] = useState(false);
  const zoneList = useMemo(() => {
    const own = deviceZone();
    return [
      {
        value: "",
        label:
          own === ""
            ? t("common.thisdevice")
            : t("settings.dateTime.zoneDevice", { zone: zoneLabel(own) }),
      },
      ...zoneChoices(),
    ];
  }, [t]);
  const storedZone =
    zoneList.find((choice) => choice.value === timezone) ??
    // A stored id the runtime cannot enumerate is still shown: otherwise the row
    // reads as unset while the vault holds a zone.
    (timezone === "" ? zoneList[0] : { value: timezone, label: zoneLabel(timezone) });
  const zoneFilter = zoneQuery.trim().toLowerCase();
  const visibleZones =
    zoneFilter === ""
      ? zoneList
      : zoneList.filter(
          (choice) =>
            choice.label.toLowerCase().includes(zoneFilter) ||
            choice.value.toLowerCase().includes(zoneFilter),
        );

  const dateLabels = (DATE_FORMATS as readonly DateFormat[]).map((value) =>
    value === "system"
      ? t("settings.dateTime.dateSystem")
      : formatCivilDate(SAMPLE_DATE, { ...display, dateFormat: value }),
  );
  const timeLabels = (TIME_FORMATS as readonly TimeFormat[]).map((value) =>
    value === "system"
      ? t("settings.dateTime.timeSystem")
      : t(value === "24h" ? "settings.dateTime.time24" : "settings.dateTime.time12"),
  );

  return (
    <>
      <SelectBlock
        label={t("settings.dateTime.dateLabel")}
        options={DATE_FORMATS}
        labels={dateLabels}
        value={dateFormat}
        onPick={(v) => onDate(v === "system" ? null : v)}
        testId="settings.dateTime.date-select"
      />
      <SegmentBlock
        label={t("settings.dateTime.timeLabel")}
        options={TIME_FORMATS}
        labels={timeLabels}
        value={timeFormat}
        onPick={(v) => onTime(v === "system" ? null : v)}
        testId="settings.dateTime.time-segmented"
      />
      <div style={CARD_STYLE}>
        <div style={BLOCK_LABEL_STYLE}>{t("settings.dateTime.zoneLabel")}</div>
        {/* Hand-rolled, not `<Button>`: a listbox opener and `role="option"` rows
            carry roles a button primitive does not. Geometry is `SELECT_STYLE`. */}
        <button
          type="button"
          onClick={() => {
            setZoneFailed(false);
            setZoneOpen((open) => !open);
          }}
          aria-expanded={zoneOpen}
          aria-haspopup="listbox"
          aria-label={t("settings.dateTime.zoneLabel")}
          aria-describedby={ZONE_HELP_ID}
          data-testid="settings.dateTime.zone-select"
          style={{ ...SELECT_STYLE, display: "flex", alignItems: "center", justifyContent: "space-between", gap: "var(--space-2)", textAlign: "start" }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {storedZone?.label ?? t("common.thisdevice")}
          </span>
          <Icon name={zoneOpen ? "chevron-up" : "chevron-down"} size={16} />
        </button>
        {zoneOpen && (
          <>
            <SheetInput
              value={zoneQuery}
              onChange={setZoneQuery}
              placeholder={t("settings.dateTime.zoneSearchPlaceholder")}
              ariaLabel={t("settings.dateTime.zoneSearchPlaceholder")}
              testId="settings.dateTime.zone-search"
              autoFocus
            />
            <div
              role="listbox"
              aria-label={t("settings.dateTime.zoneLabel")}
              data-testid="settings.dateTime.zone-list"
              style={{ maxHeight: "45vh", overflowY: "auto", marginTop: "var(--space-2)", border: "1px solid var(--line-1)", borderRadius: "var(--radius-2)" }}
            >
              {visibleZones.map((choice, index) => (
                <button
                  key={choice.value}
                  type="button"
                  role="option"
                  aria-selected={choice.value === timezone}
                  onClick={() => {
                    setZoneOpen(false);
                    setZoneQuery("");
                    // Cleared before the write: a retry must not wear the last refusal.
                    setZoneFailed(false);
                    onZone(choice.value === "" ? null : choice.value, () => setZoneFailed(true));
                  }}
                  data-testid={`settings.dateTime.zone-option.${index}`}
                  data-value={choice.value}
                  style={{
                    display: "block",
                    width: "100%",
                    minHeight: 40,
                    padding: "0 var(--space-3)",
                    textAlign: "start",
                    background: choice.value === timezone ? "var(--accent-soft)" : "transparent",
                    border: 0,
                    borderBlockEnd: "1px solid var(--line-1)",
                    color: "var(--fg-1)",
                    fontFamily: "var(--font-sans)",
                    fontSize: "var(--text-md)",
                  }}
                >
                  {choice.label}
                </button>
              ))}
            </div>
          </>
        )}
        <div
          id={ZONE_HELP_ID}
          role={zoneFailed ? "alert" : "status"}
          style={{
            fontSize: "var(--text-sm)",
            marginTop: "var(--space-2)",
            color: zoneFailed ? "var(--danger)" : "var(--fg-2)",
          }}
        >
          {zoneFailed ? t("settings.dateTime.errorSave") : t("settings.dateTime.zoneHelper")}
        </div>
      </div>
    </>
  );
}

/** Settings → Appearance display-language selector. Like Theme, this is a
 *  device-local UI preference persisted to localStorage (`myne.lang`), NOT the
 *  encrypted `vault.prefs` blob — the language must be selectable pre-unlock
 *  (Welcome / Unlock render pre-vault). `setLanguage` writes localStorage +
 *  `i18n.changeLanguage`, which re-renders every `useTranslation` subscriber
 *  (this sheet + the editor behind it) without a reload. Shares desktop's
 *  `SUPPORTED_LANGUAGES` + `settings.language.*` keys (MYND-485). */
function LanguageBlock() {
  const { t, i18n } = useTranslation();
  // `resolvedLanguage` is the active locale after fallback (`tr-TR` → `tr`);
  // guard an unsupported value so the <select> always has a matching <option>.
  const active = i18n.resolvedLanguage ?? i18n.language;
  const value = SUPPORTED_CODES.includes(active) ? active : "en";
  return (
    <SelectBlock
      label={t("settings.language.label")}
      options={SUPPORTED_CODES as readonly LanguageCode[]}
      labels={SUPPORTED_CODES.map(
        (code) => SUPPORTED_LANGUAGES.find((l) => l.code === code)?.label ?? code,
      )}
      value={value as LanguageCode}
      onPick={setLanguage}
      helper={t("settings.language.helper")}
      testId="settings.language-select"
    />
  );
}

/** Settings → Appearance → Custom themes (MYND-598). Read-only: palettes are
 *  vault content authored on a computer, so a row is an apply control and
 *  nothing more — there is no import/export/delete affordance to render.
 *
 *  Mounted only when there IS a theme to show (0.17.0 owner pass). An empty card
 *  whose whole content is "there are none yet" reads as a step the user missed;
 *  the panel's own rows already fill the surface, so nothing looks broken. */
function CustomThemesBlock({
  entries,
  selected,
  onPick,
}: {
  entries: readonly CustomThemeEntry[];
  selected: string | null | undefined;
  onPick: (entry: CustomThemeEntry) => void;
}) {
  const { t } = useTranslation();
  return (
    <div data-testid="settings.custom-themes" style={CARD_STYLE}>
      <div style={rowLabel}>{t("settings.customThemes.label")}</div>
      <div style={{ marginTop: 6, fontSize: 12, color: "var(--fg-3)", lineHeight: 1.4 }}>
        {t("settings.customThemes.readOnlyHelper")}
      </div>
      {entries.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 12 }}>
          {entries.map((entry) => {
            const on = selected === entry.name;
            return (
              <div
                key={entry.name}
                data-testid="settings.custom-theme-row"
                data-theme-name={entry.name}
                data-selected={on ? "true" : "false"}
                // The row IS the apply control — a tap applies the theme,
                // matching every other tappable row in this sheet. Since
                // myne#728 task 16 that means a real one: `tappable` gives it
                // the role, the Tab stop and the Enter/Space handling a
                // screen reader and an external keyboard need, and `pressed`
                // is what says WHICH theme is the applied one (`aria-selected`
                // is not valid on a button).
                {...tappable({ onActivate: () => onPick(entry), pressed: on })}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 44,
                  padding: "8px 10px",
                  borderRadius: 8,
                  cursor: "pointer",
                  background: on ? "var(--accent-soft)" : "var(--bg-2)",
                  border: on ? "1px solid var(--accent)" : "1px solid var(--line-1)",
                }}
              >
                <ThemeChiplet palette={entry.palette} testId="settings.custom-theme-swatch" />
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 15,
                    color: "var(--fg-1)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {entry.name}
                </span>
                {on && (
                  <span style={{ flex: "none", fontSize: 12, fontWeight: 600, color: "var(--accent)" }}>
                    {t("settings.customThemes.appliedBadge")}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** A settings toggle row (title + optional subtitle + iOS switch).
 *
 * `disabled` exists for the rows whose control is real but whose backend this
 * client does not ship (myne-md/myne#880). It disables the SWITCH rather than
 * the row, so the title and the helper sentence stay readable: the point of
 * gating rather than hiding is that the absence is stated, and a row a reader
 * cannot read states nothing. */
function ToggleRow({
  title,
  subtitle,
  on,
  onToggle,
  first = false,
  disabled = false,
  testId,
}: {
  title: string;
  subtitle?: string;
  on: boolean;
  onToggle: () => void;
  first?: boolean;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <div
      data-testid={testId}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "11px 14px",
        borderTop: first ? undefined : "1px solid var(--line-1)",
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 16, color: "var(--fg-1)" }}>{title}</div>
        {subtitle && <div style={{ fontSize: 12, color: "var(--fg-3)", marginTop: 2, lineHeight: 1.4 }}>{subtitle}</div>}
      </div>
      <Switch on={on} onToggle={onToggle} disabled={disabled} />
    </div>
  );
}

// ── Root category list (Obsidian-style drill-down) ───────────────────────────

/** Monochrome 20px line glyphs for the root category rows. `currentColor` so
 *  they inherit the row's muted icon tint. */
const CAT_GLYPH: Record<string, ReactNode> = {
  sync: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 8a8 8 0 0 0-14.5-3M4 5v4h4" />
      <path d="M4 16a8 8 0 0 0 14.5 3M20 19v-4h-4" />
    </svg>
  ),
  account: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8" r="3.4" />
      <path d="M5.5 19c0-3.3 2.9-5.5 6.5-5.5s6.5 2.2 6.5 5.5" />
    </svg>
  ),
  vault: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="4.5" width="16" height="15" rx="2" />
      <circle cx="11" cy="12" r="3" />
      <path d="M11 9V7.8M11 16.2V15M8 12H6.8M15.2 12H14" />
    </svg>
  ),
  appearance: (
    <svg width="20" height="20" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="M12 4a8 8 0 010 16z" fill="currentColor" />
    </svg>
  ),
  editor: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 20l1-4L15.5 5.5a1.8 1.8 0 012.5 0l.5.5a1.8 1.8 0 010 2.5L8 19l-4 1z" />
      <path d="M13.5 7.5l3 3" />
    </svg>
  ),
  privacy: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
      <path d="M8 10.5V8a4 4 0 018 0v2.5" />
    </svg>
  ),
  data: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 4v9" />
      <path d="M8.5 9.5L12 13l3.5-3.5" />
      <path d="M5 15v3a1.5 1.5 0 001.5 1.5h11a1.5 1.5 0 001.5-1.5v-3" />
    </svg>
  ),
  ai: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 4.5l1.7 4.3 4.3 1.7-4.3 1.7L12 16.5l-1.7-4.3L6 10.5l4.3-1.7z" />
      <path d="M17.5 16.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />
    </svg>
  ),
  about: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="8.2" />
      <path d="M12 11.5v4.5" />
      <circle cx="12" cy="8" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  ),
  // A pulse in a circle: a question mark would read as "help", not a report.
  diagnostics: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="8.2" />
      <path d="M7.5 12h2l1.5-3 2 6 1.5-3h2" />
    </svg>
  ),
};

/** A helper line under a settings group, in the sheet's own geometry.
 *
 *  The geometry is hoisted into {@link HINT_STYLE} rather than written inline,
 *  which is not tidiness: `scripts/check-token-adoption.mjs` counts hardcoded
 *  visual values PER FILE and the count may shrink, never grow. Two inline
 *  copies of these same numbers already existed here before this component; one
 *  constant is what they should have been, and it is what lets a third helper
 *  line cost nothing.
 */
function PanelHint({ children }: { children: ReactNode }) {
  return <div style={HINT_STYLE}>{children}</div>;
}

/** The two providers this build can reach, as proper nouns.
 *
 *  From `@myne/copy` rather than from i18n: a brand name reads identically in
 *  every locale, and a translated one is a wrong one. Resolved once here so the
 *  render sites read as labels rather than as calls.
 */
const PROVIDER_OPENROUTER = providerLabelOf("openrouter") ?? "OpenRouter";
const PROVIDER_OLLAMA_CLOUD = providerLabelOf("ollama-cloud") ?? "Ollama Cloud";
// Two products of one operator, added with the desktop rows (myne-md/myne#970).
// They share a host and differ by path, so the label names the PRODUCT.
const PROVIDER_OPENCODE_ZEN = providerLabelOf("opencode-zen") ?? "OpenCode Zen";
const PROVIDER_OPENCODE_GO = providerLabelOf("opencode-go") ?? "OpenCode Go";
const PROVIDER_CUSTOM = providerLabelOf("custom") ?? "Custom provider";

const CUSTOM_REJECTION_KEY: Record<CustomUrlRejection, string> = {
  empty: "settings.ai.customProviderRejected.empty",
  not_https: "settings.ai.customProviderRejected.notHttps",
  whitespace: "settings.ai.customProviderRejected.whitespace",
  missing_host: "settings.ai.customProviderRejected.missingHost",
  user_info: "settings.ai.customProviderRejected.userInfo",
  query: "settings.ai.customProviderRejected.query",
  fragment: "settings.ai.customProviderRejected.fragment",
  invalid_host: "settings.ai.customProviderRejected.invalidHost",
  invalid_port: "settings.ai.customProviderRejected.invalidPort",
};

/** The wire names this build knows, and the one place the summary decides.
 *
 *  A stored provider outside this set reads as "None": the host treats it as no
 *  provider, and a summary naming it would describe a selection the request path
 *  ignores. Kept as one list so a new provider is one edit rather than two that
 *  can disagree.
 */
const KNOWN_PROVIDERS: readonly string[] = [
  "ollama-cloud",
  "openrouter",
  "opencode-zen",
  "opencode-go",
  "custom",
];

/** What the root row says about AI without opening the panel.
 *
 *  Deliberately the CURRENT STATE rather than a badge. "Off" is the shipped
 *  default and the honest thing to show, and once a provider is named, naming it
 *  here tells the user where their notes would go without a drill-down. Same
 *  reasoning the sync row's summary follows.
 */
function aiSummary(prefs: PrefsView, t: TFunction): string {
  if (!prefs.ai_enabled) return t("settings.archive.off");
  const provider = prefs.ai_provider;
  if (provider === null) return t("settings.ai.providerNone");
  // A stored provider this build does not know reads as "None", not as its raw
  // wire value: the host treats it as no provider rather than guessing, and a
  // summary that named it would describe a selection the request path ignores.
  if (!KNOWN_PROVIDERS.includes(provider)) {
    return t("settings.ai.providerNone");
  }
  return providerLabelOf(provider) ?? t("settings.ai.providerNone");
}

/**
 * AI settings: the device opt-in, the provider, its key, and its model.
 *
 * **Discovery, not enforcement.** Every control here writes a preference, and
 * the host re-reads all of them at request time through its own gate
 * (`provider_gate.rs`). A panel that hid a control would not stop a request, and
 * a panel that showed one does not authorise it. That split is why this can be
 * read as ordinary UI.
 *
 * **The key is write-only.** There is no getter for it anywhere: the host marks
 * the field serde-skip so it never reaches page context, and this panel decides
 * between "Add key" and "Replace key" from the boolean `aiProviderHasKey`
 * returns. The draft is cleared the moment it is submitted.
 *
 * **The consent screen is not here.** Naming a provider and pasting a key are
 * configuration; agreeing to send note text to a named recipient is a decision,
 * and it gets its own screen. Putting an approval control in a settings list is
 * how consent becomes a checkbox nobody reads.
 */
function AiPanel({
  prefs,
  hasKey,
  models,
  modelsState,
  customView,
  onEnabled,
  onProvider,
  onKey,
  onModel,
  onLoadModels,
  onRevoke,
  onCustomUrlSave,
  onCustomKeySave,
  onCustomKeyRevoke,
  onCustomConsentOpen,
  onToast,
}: {
  prefs: PrefsView;
  hasKey: boolean;
  models: string[];
  modelsState: "idle" | "loading" | "failed";
  customView: CustomProviderView | null;
  onEnabled: (on: boolean) => void;
  onProvider: (wire: string | null) => void;
  onKey: (key: string) => void;
  onModel: (model: string) => void;
  onLoadModels: () => void;
  onRevoke: () => void;
  onCustomUrlSave: (url: string) => Promise<CustomProviderView>;
  onCustomKeySave: (key: string) => Promise<CustomProviderView>;
  onCustomKeyRevoke: () => Promise<CustomProviderView>;
  onCustomConsentOpen: () => void;
  onToast: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [keyDraft, setKeyDraft] = useState("");
  const [customUrlDraft, setCustomUrlDraft] = useState("");
  const [customUrlRejection, setCustomUrlRejection] = useState<CustomUrlRejection | null>(null);
  const [customKeyDraft, setCustomKeyDraft] = useState("");
  const [customKeyRejected, setCustomKeyRejected] = useState(false);
  const provider = prefs.ai_provider;

  /**
   * Two steps, ONE dialog (owner, 2026-12-04: "setup AI ayrı bir dialog
   * olmamalı… tek dialogda dönmeli, ileri geri").
   *
   * The first-run explainer used to be its own `Sheet` stacked over this panel,
   * so the same setup asked to be dismissed twice and the trust sentence landed
   * on a surface the user had to leave before choosing a provider. Now step 0
   * says what the feature is and asks the one question worth asking first, and
   * step 1 is the provider, key and model. A device that is already set up opens
   * straight on step 1 — the intro is for the state it describes.
   */
  const [step, setStep] = useState<0 | 1>(prefs.ai_enabled && provider !== null ? 1 : 0);
  /** Which option sheet is open over the panel: the provider list or the model
   *  list. One at a time, because a second sheet over a sheet is a maze. */
  const [picker, setPicker] = useState<"provider" | "model" | null>(null);
  /** The memory roster's own sheet (owner, 2026-12-07). It was an inline section
   *  in this panel; it is one row now, and the section lives one sheet down. */
  const [memoryOpen, setMemoryOpen] = useState(false);

  const providerOptions: { wire: string | null; label: string; testId: string }[] = [
    { wire: null, label: t("settings.ai.providerNone"), testId: "none" },
    { wire: "openrouter", label: PROVIDER_OPENROUTER, testId: "openrouter" },
    { wire: "ollama-cloud", label: PROVIDER_OLLAMA_CLOUD, testId: "ollama-cloud" },
    { wire: "opencode-zen", label: PROVIDER_OPENCODE_ZEN, testId: "opencode-zen" },
    { wire: "opencode-go", label: PROVIDER_OPENCODE_GO, testId: "opencode-go" },
    { wire: "custom", label: PROVIDER_CUSTOM, testId: "custom" },
  ];

  useEffect(() => {
    if (provider !== "custom") {
      setCustomUrlDraft("");
      setCustomUrlRejection(null);
      setCustomKeyDraft("");
      setCustomKeyRejected(false);
      return;
    }
    setCustomUrlDraft(customView?.url ?? "");
    setCustomUrlRejection(null);
    if ((customView?.url ?? "") === "") setCustomKeyDraft("");
    setCustomKeyRejected(false);
  }, [provider, customView?.url]);

  /**
   * **The introduction, with its answer pinned to the bottom of the sheet.**
   *
   * The two actions used to sit in the flow of the panel, so "Skip / Continue"
   * scrolled away behind the next section's heading (owner, 2026-12-04: they
   * "altta sticky olmalı sheette"). `position: sticky` on the footer keeps them
   * on the sheet's own bottom edge without a second layout, and Continue is
   * BLOCKED until the switch above it says yes, because a setup flow that lets
   * you past the one question it asks has asked nothing.
   */
  if (step === 0) {
    return (
      <div data-testid="settings.ai-step-intro" style={INTRO_STACK}>
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
          <h3 style={INTRO_TITLE}>{t("aiOnboarding.title")}</h3>
          <p style={INTRO_BODY}>{t("aiOnboarding.intro")}</p>
          {/* Load-bearing: rendered verbatim, never translated — the same literal
              the desktop surface prints. */}
          <p data-testid="aiOnboarding.trust-invariant" style={{ ...INTRO_BODY, color: "var(--fg-1)" }}>
            {AI_TRUST_INVARIANT}
          </p>
          <Group>
            <ToggleRow
              first
              title={t("aiOnboarding.enableLabel")}
              on={prefs.ai_enabled}
              onToggle={() => onEnabled(!prefs.ai_enabled)}
              testId="settings.ai-enabled-intro"
            />
          </Group>
        </div>
        <div style={STICKY_FOOTER}>
          <Button
            variant="secondary"
            full={false}
            data-testid="settings.ai-intro-skip"
            onClick={() => setStep(1)}
            style={{ flex: 1 }}
          >
            {t("aiOnboarding.skip")}
          </Button>
          <Button
            full={false}
            data-testid="settings.ai-intro-next"
            disabled={!prefs.ai_enabled}
            onClick={() => setStep(1)}
            style={{ flex: 1 }}
          >
            {t("common.continue")}
          </Button>
        </div>
      </div>
    );
  }

  const chosenProvider = providerOptions.find((option) => option.wire === provider) ?? providerOptions[0]!;
  const isCustom = provider === "custom";
  const displayModel = isCustom ? (customView?.model ?? null) : prefs.ai_provider_model;
  const chosenModel =
    displayModel ?? (models.length > 0 ? t("settings.ai.providerModelUnfetched") : t("settings.ai.providerKeyNone"));

  const commitCustomUrl = async () => {
    try {
      await onCustomUrlSave(customUrlDraft.trim());
    } catch (err) {
      const reason = customUrlRejectionOf(err);
      if (reason !== null) {
        setCustomUrlRejection(reason);
      } else {
        onToast(t("settings.ai.customProviderSaveFailed"));
      }
    }
  };

  const commitCustomKey = async () => {
    const next = customKeyDraft.trim();
    if (next.length === 0) return;
    try {
      await onCustomKeySave(next);
      setCustomKeyDraft("");
      setCustomKeyRejected(false);
    } catch (err) {
      if (customProviderKeyRejected(err)) {
        setCustomKeyRejected(true);
      } else {
        onToast(t("settings.ai.customProviderSaveFailed"));
      }
    }
  };

  const revokeCustomKey = async () => {
    try {
      await onCustomKeyRevoke();
      setCustomKeyDraft("");
      setCustomKeyRejected(false);
    } catch {
      onToast(t("settings.ai.customProviderSaveFailed"));
    }
  };

  const modelSection = (
    <>
      <SectionLabel>{t("settings.ai.providerModelLabel")}</SectionLabel>
      <Group>
        {models.length > 0 ? (
          <Row first onClick={() => setPicker("model")} testId="settings.ai-model">
            <span style={rowLabel}>{t("settings.ai.providerModelLabel")}</span>
            <span style={rowValue} data-testid="settings.ai-model-value">
              {chosenModel}
            </span>
            <RowChevron />
          </Row>
        ) : modelsState === "loading" ? (
          <Row first>
            <span style={rowLabel}>{t("settings.ai.providerModelLoad")}</span>
            <Spinner size={18} />
          </Row>
        ) : (
          <Row first onClick={onLoadModels} testId="settings.ai-models-load">
            <span style={rowLabel}>
              {modelsState === "failed"
                ? t("settings.ai.providerError.failed")
                : t("settings.ai.providerModelLoad")}
            </span>
            <RowChevron />
          </Row>
        )}
      </Group>
      <PanelHint>
        {displayModel === null
          ? t("settings.ai.providerModelUnfetched")
          : t("settings.ai.providerModelHelper")}
      </PanelHint>
    </>
  );

  return (
    <div style={PANEL_STACK} data-testid="settings.ai-step-setup">
      {/* **Three rows, not a wall** (owner, 2026-12-04: "şu ai paneli başlı başına
          kaos, çok fazla seçenek var ve hepsi alt alta"). The provider and the
          model were four toggles and one toggle per fetched model, stacked, with
          the key's own controls three sections apart from the key's removal.
          Each question is now ONE row that names its current answer and opens a
          sheet of options, and everything about the key sits in one group.
          The enable row had no heading, which is the desktop's shape since
          myne-md/myne#867: whether AI runs at all is the panel's first question. */}
      <Group>
        <ToggleRow
          first
          title={t("settings.ai.mobileEnableLabel")}
          subtitle={t("settings.ai.mobileEnableHelper")}
          on={prefs.ai_enabled}
          onToggle={() => onEnabled(!prefs.ai_enabled)}
          testId="settings.ai-enabled"
        />
      </Group>

      {prefs.ai_enabled && (
        <>
          <SectionLabel>{t("settings.ai.groupAnswering")}</SectionLabel>
          <Group>
            <Row first onClick={() => setPicker("provider")} testId="settings.ai-provider">
              <span style={rowLabel}>{t("settings.ai.providerLabel")}</span>
              <span style={rowValue} data-testid="settings.ai-provider-value">
                {chosenProvider.label}
              </span>
              <RowChevron />
            </Row>
          </Group>
          <PanelHint>{t("settings.ai.providerHelper")}</PanelHint>

          {provider !== null &&
            (isCustom ? (
              <>
                <SectionLabel>{t("settings.ai.customProviderUrlLabel")}</SectionLabel>
                <Group>
                  <div style={KEY_ROW}>
                    <SheetInput
                      mono
                      value={customUrlDraft}
                      onChange={(v) => {
                        setCustomUrlDraft(v);
                        if (customUrlRejection !== null) setCustomUrlRejection(null);
                      }}
                      onBlur={() => void commitCustomUrl()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitCustomUrl();
                        }
                      }}
                      placeholder="https://api.example.com/v1"
                      ariaLabel={t("settings.ai.customProviderUrlLabel")}
                      describedBy={
                        customUrlRejection !== null ? "settings-ai-custom-url-error" : undefined
                      }
                      testId="settings.ai-custom-url"
                    />
                  </div>
                  {customUrlRejection !== null && (
                    <div
                      id="settings-ai-custom-url-error"
                      role="alert"
                      data-testid="settings.ai.custom-url-error"
                      style={{ ...HINT_STYLE, color: "var(--danger)" }}
                    >
                      {t(CUSTOM_REJECTION_KEY[customUrlRejection])}
                    </div>
                  )}
                </Group>
                <PanelHint>{t("settings.ai.customProviderHelper")}</PanelHint>

                <SectionLabel>{t("settings.ai.providerKeyLabel")}</SectionLabel>
                <Group>
                  <div style={KEY_ROW}>
                    <SheetInput
                      type="password"
                      mono
                      value={customKeyDraft}
                      onChange={(v) => {
                        setCustomKeyDraft(v);
                        if (customKeyRejected) setCustomKeyRejected(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitCustomKey();
                        }
                      }}
                      placeholder={
                        customView?.has_key
                          ? t("settings.ai.providerKeyReplace")
                          : t("settings.ai.providerKeyAdd")
                      }
                      ariaLabel={t("settings.ai.providerKeyLabel")}
                      describedBy={
                        customKeyRejected ? "settings-ai-custom-key-error" : undefined
                      }
                      testId="settings.ai-custom-key"
                    />
                    <div
                      data-testid="settings.ai-custom-key-save"
                      style={{ paddingTop: "var(--space-2)" }}
                    >
                      <Button
                        disabled={customKeyDraft.trim() === ""}
                        onClick={() => void commitCustomKey()}
                      >
                        {customView?.has_key
                          ? t("settings.ai.mobileKeyReplace")
                          : t("settings.ai.mobileKeyAdd")}
                      </Button>
                    </div>
                  </div>
                  {customView?.has_key && (
                    <Row onClick={() => void revokeCustomKey()} testId="settings.ai-custom-key-revoke">
                      <span style={{ ...rowLabel, color: "var(--danger)" }}>
                        {t("settings.ai.providerKeyRevoke")}
                      </span>
                      <RowChevron />
                    </Row>
                  )}
                </Group>
                {customKeyRejected && (
                  <div
                    id="settings-ai-custom-key-error"
                    role="alert"
                    data-testid="settings.ai.custom-key-error"
                    style={{ ...HINT_STYLE, color: "var(--danger)" }}
                  >
                    {t("settings.ai.customProviderKeyRejected")}
                  </div>
                )}
                <PanelHint>
                  {customView?.has_key
                    ? t("settings.ai.providerKeyStored")
                    : t("settings.ai.providerKeyNone")}
                </PanelHint>

                {modelSection}

                {customView?.authority && !customView.consent_current && (
                  <>
                    <SectionLabel>{t("settings.ai.mobileApproveLabel")}</SectionLabel>
                    <Group>
                      <Row first onClick={onCustomConsentOpen} testId="settings.ai-custom-approve-here">
                        <span style={rowLabel}>
                          {t("settings.ai.customProviderConsentReview", {
                            authority: customView.authority,
                          })}
                        </span>
                        <RowChevron />
                      </Row>
                    </Group>
                    <PanelHint>
                      {t("settings.ai.customProviderConsentNeeded", {
                        authority: customView.authority,
                      })}
                    </PanelHint>
                  </>
                )}
                {customView?.authority && customView.consent_current && (
                  <PanelHint>
                    <span data-testid="settings.ai.custom-consent-current">
                      {t("settings.ai.customProviderConsentGiven", {
                        authority: customView.authority,
                      })}
                    </span>
                  </PanelHint>
                )}
              </>
            ) : (
              <>
                <SectionLabel>{t("settings.ai.providerKeyLabel")}</SectionLabel>
                <Group>
                  <div style={KEY_ROW}>
                    <SheetInput
                      type="password"
                      mono
                      value={keyDraft}
                      onChange={setKeyDraft}
                      placeholder={hasKey ? t("settings.ai.providerKeyReplace") : t("settings.ai.providerKeyAdd")}
                    />
                    <div data-testid="settings.ai-key-save" style={{ paddingTop: "var(--space-2)" }}>
                      <Button
                        disabled={keyDraft.trim() === ""}
                        onClick={() => {
                          onKey(keyDraft.trim());
                          setKeyDraft("");
                        }}
                      >
                        {hasKey ? t("settings.ai.mobileKeyReplace") : t("settings.ai.mobileKeyAdd")}
                      </Button>
                    </div>
                  </div>
                  {hasKey && (
                    <Row onClick={onRevoke} testId="settings.ai-revoke">
                      <span style={{ ...rowLabel, color: "var(--danger)" }}>{t("settings.ai.providerKeyRevoke")}</span>
                      <RowChevron />
                    </Row>
                  )}
                </Group>
                <PanelHint>{hasKey ? t("settings.ai.mobileRevokeHelper") : t("settings.ai.providerKeyNone")}</PanelHint>

                {modelSection}

                {!consentIsDeviceScoped(prefs.ai_provider_consent, provider) && (
                  <>
                    <SectionLabel>{t("settings.ai.mobileApproveLabel")}</SectionLabel>
                    <Group>
                      <Row first onClick={() => onProvider(provider)} testId="settings.ai-approve-here">
                        <span style={rowLabel}>{t("settings.ai.mobileApproveLabel")}</span>
                        <RowChevron />
                      </Row>
                    </Group>
                    <PanelHint>{t("settings.ai.mobileApproveHelper")}</PanelHint>
                  </>
                )}
              </>
            ))}

          {/* Agent memory + personality (myne-md/myne#697), gated on the opt-in
              only: local runs write memory too, so a provider gate would make an
              enabled device's memory invisible. **One row, not an inline
              section** (owner, 2026-12-07): the roster and the personality editor
              are unchanged, one sheet down. */}
          <SectionLabel>{t("settings.ai.memorySectionLabel")}</SectionLabel>
          <Group>
            <Row first onClick={() => setMemoryOpen(true)} testId="settings.ai-memory-open">
              <span style={rowLabel}>{t("settings.memory.heading")}</span>
              <RowChevron />
            </Row>
          </Group>
        </>
      )}

      {memoryOpen && (
        <Sheet onClose={() => setMemoryOpen(false)} padded label={t("settings.memory.heading")}>
          <SheetHeader
            title={t("settings.memory.heading")}
            actionLabel={t("common.done")}
            onAction={() => setMemoryOpen(false)}
          />
          {/* The sheet's own header carries the title, so the section's heading is
              suppressed rather than printed twice. */}
          <MemorySection onToast={onToast} showHeading={false} />
        </Sheet>
      )}

      {picker !== null && (
        <Sheet onClose={() => setPicker(null)} padded>
          <SheetHeader
            title={picker === "provider" ? t("settings.ai.providerLabel") : t("settings.ai.providerModelLabel")}
            actionLabel={t("common.done")}
            onAction={() => setPicker(null)}
          />
          {picker === "provider"
            ? providerOptions.map((option) => (
                <ActionRow
                  key={option.testId}
                  icon={option.wire === provider ? "check" : "cloud"}
                  label={option.label}
                  testId={`settings.ai-provider-${option.testId}`}
                  onClick={() => {
                    setPicker(null);
                    onProvider(option.wire);
                  }}
                />
              ))
            : models.map((m) => (
                <ActionRow
                  key={m}
                  icon={m === displayModel ? "check" : "message-square"}
                  label={m}
                  testId={`settings.ai-model-${m}`}
                  onClick={() => {
                    setPicker(null);
                    onModel(m);
                  }}
                />
              ))}
        </Sheet>
      )}
    </div>
  );
}

/** A root drill-down row: leading glyph, label, optional trailing value, chevron. */
function CategoryRow({
  glyph,
  label,
  value,
  first = false,
  testId,
  onClick,
}: {
  glyph: string;
  label: string;
  value?: string;
  first?: boolean;
  /** Optional, and only where a scenario has to reach the panel behind this
   *  row. Without one a spec matches the translated LABEL, which passes in
   *  English and fails in every other locale as though the feature were
   *  broken. */
  testId?: string;
  onClick: () => void;
}) {
  return (
    <Row first={first} testId={testId} onClick={onClick}>
      <span style={{ display: "flex", alignItems: "center", gap: 13, minWidth: 0 }}>
        <span style={{ display: "flex", color: "var(--fg-2)", flex: "none" }}>{CAT_GLYPH[glyph]}</span>
        <span style={rowLabel}>{label}</span>
      </span>
      <span style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
        {value && (
          <span style={{ fontSize: 15, color: "var(--fg-3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {value}
          </span>
        )}
        <RowChevron />
      </span>
    </Row>
  );
}

// ── SettingsSheet ─────────────────────────────────────────────────────────────

export type Panel =
  | "root"
  // category detail panels
  | "account"
  // The vault-scoped group, its own root category since myne-md/myne#880: name,
  // icon, change password and quick unlock all act on the VAULT, and desktop
  // groups them the same way (Account's own `vault` topic). Mobile's drill-down
  // stack cannot carry a heading inside Account without a second scroll region,
  // so the group is a category a reader can land on (design-notes/ui/0695).
  | "vault"
  | "appearance"
  | "editor"
  | "privacy"
  | "data"
  // Remote AI providers and the agent (myne-md/myne#456). A TOP-LEVEL panel,
  // peer to the categories above rather than nested under Privacy: the feature
  // has its own tab in the bottom bar, and burying its configuration under
  // another category would say the opposite of what that tab says.
  | "ai"
  | "about"
  // Its own category, as on the desktop: "what is this build" and "what is going
  // wrong" are asked at different moments.
  | "diagnostics"
  // deeper action panels (nested under a category)
  | "change-password"
  | "delete-vault"
  // MYND-555: editor format-bar customization (device-local layout).
  | "format-bar"
  // Sync (MYND-459): the sync settings panel + its sub-screens.
  | "sync"
  | "sync-endpoint"
  | "sync-enroll"
  | "sync-approve"
  | "sync-devices"
  | "sync-members";

/**
 * Format-bar layout editor (MYND-555) — reorder + show/hide the editor's
 * above-keyboard format actions.
 *
 * Reorder is move-up / move-down buttons, NOT drag-and-drop: the row already owns
 * the horizontal-scroll gesture on the bar itself, and a long-press-drag inside a
 * modal sheet on a phone fights the sheet's own dismiss gesture. Two explicit
 * buttons are also the accessible affordance, and they are what desktop's panel
 * offers (`settings.toolbarCustomize.moveUp` / `moveDown` already exist).
 *
 * Both writes send the WHOLE list — the setters are whole-value, and the resolver
 * is total, so a partial write is never a valid intermediate state. `order` is
 * always written as the fully-resolved 12-id list rather than a sparse diff, so a
 * later vocabulary addition appends predictably instead of interleaving.
 */
function FormatBarPanel({
  order,
  hidden,
  onOrder,
  onHidden,
}: {
  order: string[];
  hidden: string[];
  onOrder: (next: string[]) => void;
  onHidden: (next: string[]) => void;
}) {
  const { t } = useTranslation();
  const resolved = resolveFormatBarOrder(order);
  const hiddenSet = new Set(hidden);

  const move = (i: number, delta: number) => {
    const j = i + delta;
    if (j < 0 || j >= resolved.length) return;
    const next = [...resolved];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onOrder(next);
  };
  const toggle = (id: string) => {
    const next = hiddenSet.has(id) ? hidden.filter((x) => x !== id) : [...hidden, id];
    // Sorted so the optimistic draft matches what the codec canonicalizes on
    // disk — otherwise the panel would re-render in a different order than the
    // next `prefs_read` returns.
    onHidden([...next].sort());
  };

  const labelFor = (id: string): string => {
    const key = formatBarLabelKey(id);
    return key ? t(key) : id;
  };

  return (
    <div style={PANEL_STACK}>
      <Group>
        {resolved.map((id, i) => {
          const isHidden = hiddenSet.has(id);
          return (
            <Row key={id} first={i === 0} testId={`settings.format-bar-item-${id}`}>
              <span
                style={{
                  ...rowLabel,
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  // A hidden action stays listed (that is how you bring it back)
                  // but reads as inactive.
                  color: isHidden ? "var(--fg-3)" : "var(--fg-1)",
                }}
              >
                {labelFor(id)}
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 4, flex: "none" }}>
                <IconBtn
                  label={t("settings.toolbarCustomize.moveUp")}
                  disabled={i === 0}
                  testId={`settings.format-bar-up-${id}`}
                  onClick={() => move(i, -1)}
                >
                  <path d="M3 8l5-5 5 5" />
                </IconBtn>
                <IconBtn
                  label={t("settings.toolbarCustomize.moveDown")}
                  disabled={i === resolved.length - 1}
                  testId={`settings.format-bar-down-${id}`}
                  onClick={() => move(i, 1)}
                >
                  <path d="M3 5l5 5 5-5" />
                </IconBtn>
                {/* `Switch` takes no testId, so the hook hangs on a wrapper —
                    a click at its center lands on the switch itself. */}
                <span data-testid={`settings.format-bar-toggle-${id}`} style={{ display: "flex", flex: "none" }}>
                  <Switch on={!isHidden} onToggle={() => toggle(id)} />
                </span>
              </span>
            </Row>
          );
        })}
      </Group>
    </div>
  );
}

/** Small square icon button used by {@link FormatBarPanel}'s reorder controls. */
function IconBtn({
  label,
  disabled,
  onClick,
  testId,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      data-testid={testId}
      onClick={onClick}
      style={{
        width: 32,
        height: 32,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        border: "1px solid var(--line-1)",
        borderRadius: 8,
        background: "transparent",
        color: disabled ? "var(--line-2)" : "var(--fg-2)",
        cursor: disabled ? "default" : "pointer",
        flex: "none",
      }}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}

/** Parent panel for the header back button (one level up the stack). */
const PANEL_PARENT: Record<Panel, Panel> = {
  root: "root",
  account: "root",
  vault: "root",
  appearance: "root",
  editor: "root",
  privacy: "root",
  data: "root",
  ai: "root",
  about: "root",
  diagnostics: "root",
  "change-password": "vault",
  "format-bar": "editor",
  "delete-vault": "account",
  sync: "root",
  "sync-endpoint": "sync",
  "sync-enroll": "sync",
  "sync-approve": "sync-devices",
  "sync-devices": "sync",
  "sync-members": "sync",
};

/** Stack depth per panel — drives the slide direction of the panel transition
 *  (deeper → slide in from the right; shallower → slide in from the left). */
const PANEL_DEPTH: Record<Panel, number> = {
  root: 0,
  account: 1,
  vault: 1,
  appearance: 1,
  editor: 1,
  privacy: 1,
  data: 1,
  ai: 1,
  about: 1,
  diagnostics: 1,
  "change-password": 2,
  "format-bar": 2,
  "delete-vault": 2,
  sync: 1,
  "sync-endpoint": 2,
  "sync-enroll": 2,
  "sync-devices": 2,
  "sync-members": 2,
  "sync-approve": 3,
};

/** i18n key per panel for the sheet header title (resolved with `t()` at the
 *  render site, never call `t()` at module scope).
 *
 * **The category titles come from ONE namespace, `settings.shell.panels.*`, the
 *  same keys desktop's rail uses** (myne-md/myne#880 task 12). Mobile used to mix
 *  the shell namespace with a private `settings.panelTitle.*` one, so the same
 *  panel could be called two things. The nested ACTION panels keep their own
 *  keys deliberately: they are not categories, and each names an operation
 *  ("Vault name", "Change password", "Approve device") rather than a place, so
 *  there is no desktop counterpart to share a name with. `settings.panelTitle.*`
 *  therefore survives for exactly those, which is the one namespace split that
 *  is written down rather than removed. */
const PANEL_TITLE: Record<Panel, string> = {
  root: "settings.shell.title",
  account: "settings.shell.panels.account",
  vault: "settings.shell.panels.vault",
  appearance: "settings.shell.panels.appearance",
  editor: "settings.shell.panels.editor",
  privacy: "settings.shell.panels.privacy",
  data: "settings.shell.panels.data",
  ai: "settings.shell.panels.ai",
  about: "settings.shell.panels.about",
  diagnostics: "settings.shell.panels.diagnostics",
  "change-password": "settings.changePassword.title",
  "format-bar": "settings.toolbarCustomize.label",
  "delete-vault": "settings.deleteVault.heading",
  sync: "settings.shell.panels.sync",
  "sync-endpoint": "sync.join.serverLabel",
  "sync-enroll": "sync.enroll.submit",
  "sync-devices": "sync.devices.yourDevices",
  "sync-members": "sync.members.title",
  "sync-approve": "settings.panelTitle.approveDevice",
};

/** Short, glanceable sync summary for the Settings row value (no wall-clock — SYNC-48).
 *
 *  It delegates to the shared mapping rather than keeping a third switch (myne-md/myne#1027).
 *  This WAS the third copy of "what does this status mean", and it was the one that read "On" for
 *  a device that had uploaded nothing for a day: `idle` means enrolled, not synced. The row now
 *  says exactly what the sync panel says, which is the consistency the row exists to provide.
 *
 *  `t` is passed in from the render site so this stays free of module-scope `t()`. */
function syncSummary(status: SyncStatus | null, t: TFunction): string {
  return syncStatusView(status, t).label;
}

export interface SettingsSheetProps {
  vaultId?: VaultId;
  onClose: () => void;
  onLock: () => void;
  onDeleteVaultSuccess: () => void;
  /** Panel to open on mount. Defaults to `root`. */
  initialPanel?: Panel;
  /** The Sync panel's manual door onto the approval wait (#535). Passed straight
   *  through to `SyncHubPanel`; see the prop's own note for why it exists beside
   *  the automatic route. */
  onShowApprovalCode?: () => void;
  /** The Sync panel's identity repair (myne-md/myne#1029): the row names the act
   *  while a sealed identity is what blocks the cycle, and this opens the phone's
   *  one surface that can perform it. Passed straight through to `SyncHubPanel`. */
  onUnlockIdentity?: () => void;
}

export function SettingsSheet({ vaultId, onClose, onLock, onDeleteVaultSuccess, initialPanel, onShowApprovalCode, onUnlockIdentity }: SettingsSheetProps) {
  const { t, i18n } = useTranslation();
  const { biometric, isAndroid } = usePlatform();
  const [panel, setPanel] = useState<Panel>(initialPanel ?? "root");
  // The boot cache is what the pre-unlock paint had, so it is the initial value;
  // the effect beside `eff` below replaces it with the vault's answer.
  const [choice, setChoice] = useState<ThemeChoice>(() => readStoredChoice());
  const [toast, setToast] = useState<string | null>(null);
  // Sync (MYND-459): honest enrollment status for the Sync section, plus
  // the force-sync trigger surfaced there now that the general-UI glyph is gone
  // (MYND-481).
  const { status: syncStatus, syncNow, busy: syncBusy } = useSyncStatus();

  // Change-password local secret state (wiped on every exit path + unmount).
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwBusy, setPwBusy] = useState(false);

  // Delete-vault confirm state (not secret).
  const [confirmText, setConfirmText] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Which account plane the active vault speaks for, resolved once per open by
  // the shared `useMemberVault` probe (`vault.member-unlock`) — the same
  // predicate the unlock surface and the sync panels read, so the two cannot
  // disagree. A member vault is a SHARED vault: removing it from this device is
  // reversible and it is not the member's to destroy, so its danger zone must not
  // show the owner's permanent-deletion copy ("Delete vault", "This permanently
  // deletes this vault… cannot be undone"). `unknown` renders the owner shape,
  // which is what the probe's own doc says its callers may do.
  const member = useMemberVault(vaultId) === "member";

  // Quick-unlock (PIN + biometric) state. `quStatus` reflects disk truth for
  // the active vault; the PIN fields are local secrets wiped on every exit path.
  const [quStatus, setQuStatus] = useState<QuickUnlockStatus | null>(null);
  const [pin, setPin] = useState("");
  const [showQuickUnlockSetup, setShowQuickUnlockSetup] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);

  // Vault → Markdown export (writes a plaintext tree to the app Documents dir).
  const [exporting, setExporting] = useState(false);

  async function runExport() {
    if (exporting) return;
    setExporting(true);
    try {
      if (HAS_TAURI) {
        const dest = await defaultExportDestination();
        const summary = await vaultExportMarkdown(dest.path);
        // The sentence names no folder, deliberately: the export lands in a
        // directory no file manager on either platform will open, so naming it
        // was a claim the user could not act on (myne-md/myne#504, #505). What
        // the app did is the count; where the copy goes is the chooser's answer.
        setToast(t("settings.data.exportedChoose", { count: summary.notes }));
        // Offer the platform destination chooser for the exported folder
        // (MYND-475, and the Android half is myne-md/myne#505, where a directory
        // is zipped because a document picker saves one file); additive on
        // top of the guaranteed Documents write above.
        await shareFile(dest.path);
      } else {
        setToast(t("settings.data.exportNeedsApp"));
      }
    } catch {
      setToast(t("settings.data.exportFailed"));
    } finally {
      setExporting(false);
    }
  }

  const refreshQuStatus = useCallback(() => {
    if (!HAS_TAURI) return;
    void quickUnlockStatus()
      .then(setQuStatus)
      .catch(() => setQuStatus(null));
  }, []);
  useEffect(() => refreshQuStatus(), [refreshQuStatus]);

  // ── Custom themes (read-only consumer of vault.themes, MYND-598) ───────────
  // Palettes are VAULT CONTENT that sync already delivers here; the phone lists
  // and applies them but never authors one, so there is no import/export/delete
  // affordance to build. Read ONCE per sheet, the first time the Appearance
  // panel opens — deliberately NOT live-refreshed from the sync-changed event
  // this app already listens to: the panel is a seconds-long visit, and
  // re-reading mid-visit would let rows shift (or the selected row vanish) under
  // the user's finger for no benefit. The `loaded` latch is what makes drilling
  // back into Appearance a second time free rather than another whole
  // `vault.themes` decrypt; closing the sheet unmounts it, so a later visit is
  // still fresh.
  const [customThemes, setCustomThemes] = useState<CustomThemeEntry[]>([]);
  const themesLoaded = useRef(false);
  useEffect(() => {
    if (panel !== "appearance" || !HAS_TAURI || themesLoaded.current) return;
    themesLoaded.current = true;
    let cancelled = false;
    let settled = false;
    void listCustomThemes()
      .then((entries) => {
        settled = true;
        if (cancelled) return;
        // The host hands these back in `BTreeMap` order — UTF-8 byte order, which
        // sorts "Şafak" after "Zed". Theme names are user-authored, so collate in
        // the reader's locale rather than the store's byte order (desktop's
        // `CustomThemesSection` does the same, for the same reason).
        setCustomThemes([...entries].sort((a, b) => a.name.localeCompare(b.name)));
      })
      // A cosmetic palette is not load-bearing: the host already collapses every
      // recoverable read failure to the empty store (§ 9.21.4), so the only way
      // here is a locked slot — which this panel cannot be open under. Render the
      // block empty rather than an error the user has no action to take about.
      .catch(() => {
        settled = true;
        if (!cancelled) setCustomThemes([]);
      });
    return () => {
      cancelled = true;
      // Left the panel before the read landed: unlatch, so coming back retries
      // rather than showing an empty block for the rest of the sheet's life.
      if (!settled) themesLoaded.current = false;
    };
  }, [panel]);

  // ── Vault prefs (Appearance / Editor / Privacy) ────────────────────────────
  const { prefs } = usePrefs();
  const [draft, setDraft] = useState<Partial<PrefsView>>({});
  const eff: PrefsView = { ...prefs, ...draft };

  // ── Account panel (account number + the vaults grouped under it) ──────────
  const [accountNumber, setAccountNumber] = useState<string | null>(null);
  const [accountLoad, setAccountLoad] = useState<"idle" | "ok" | "failed">("idle");
  const [accountCopied, setAccountCopied] = useState(false);
  const [vaultRows, setVaultRows] = useState<{ id: string; label: string | null; icon: string | null; current: boolean }[]>([]);
  useEffect(() => {
    if (panel !== "account" || !HAS_TAURI) return;
    let live = true;
    void personAccountNumber()
      .then((number) => {
        if (!live) return;
        setAccountNumber(number);
        setAccountLoad("ok");
      })
      .catch(() => live && setAccountLoad("failed"));
    void listVaults()
      .then((result) => {
        if (!live || !("ok" in result)) return;
        setVaultRows(
          result.ok.map((v) => ({ id: v.id, label: v.label, icon: v.icon, current: v.id === vaultId })),
        );
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [panel, vaultId]);

  /** Copy the account number, reporting on the CONTROL (a tick), not in a toast:
   *  the copied value is on the row the button belongs to. */
  const copyAccountNumber = useCallback(async (number: string): Promise<boolean> => {
    try {
      await writeText(number);
      return true;
    } catch {
      return false;
    }
  }, []);

  // The vault preference is the source of the selected row, and the boot cache is
  // only its mirror. Without this, a phone whose cache disagreed with the vault
  // (a restore, a second device, a cleared site store) opened Settings showing a
  // choice the vault does not hold — and picking the row again would have
  // written that stale value over the real one.
  const vaultThemeChoice = themeChoiceOf(eff.theme);
  useEffect(() => {
    setChoice(vaultThemeChoice);
  }, [vaultThemeChoice]);
  // Whether the editor on this device can underline anything at all
  // (myne-md/myne#880). Read once per render so the row's gate and its helper
  // sentence cannot disagree; the predicate's own module says why.
  const spellAvailable = spellCheckingAvailable();

  // ---- AI (myne-md/myne#456) ------------------------------------------------
  //
  // `aiHasKey` is a boolean rather than the key, and that is the whole shape:
  // the host marks the key serde-skip so it never reaches page context, and the
  // panel decides between "Add key" and "Replace key" from this.
  const [aiHasKey, setAiHasKey] = useState(false);
  // **Which provider is awaiting this device's approval.** Non-null puts the
  // consent screen on top of the panel, and the only writer of
  // `ai_provider_consent` is that screen's accept path: so there is no route
  // to a recorded consent that skips the disclosure.
  const [aiConsentFor, setAiConsentFor] = useState<string | null>(null);
  const [customView, setCustomView] = useState<CustomProviderView | null>(null);
  const [customConsentOpen, setCustomConsentOpen] = useState(false);
  /** Whether the AI panel's secondary blocks are open; closed on arrival. Nothing
   *  is removed, the exclusion list and the limits stay one press away. */
  const [aiAdvancedOpen, setAiAdvancedOpen] = useState(false);
  const [aiModels, setAiModels] = useState<string[]>([]);
  const [aiModelsState, setAiModelsState] = useState<"idle" | "loading" | "failed">("idle");

  // Re-read whenever the panel is opened, and whenever the provider changes.
  // NOT on mount: this is one IPC call and the panel is a seconds-long visit,
  // so reading it for every settings session that never goes near AI is work
  // nobody asked for.
  useEffect(() => {
    if (panel !== "ai" || !HAS_TAURI) return;
    let live = true;
    void aiProviderHasKey()
      .then((has) => {
        if (live) setAiHasKey(has);
      })
      .catch(() => {
        // Fail to "no key", which is the safe direction: it offers "Add key"
        // rather than "Replace key", so the user is never told a credential is
        // stored when the host could not confirm one.
        if (live) setAiHasKey(false);
      });
    return () => {
      live = false;
    };
  }, [panel, eff.ai_provider]);

  useEffect(() => {
    if (panel !== "ai" || eff.ai_provider !== "custom") {
      setCustomView(null);
      setCustomConsentOpen(false);
      return;
    }
    if (!HAS_TAURI) return;
    let live = true;
    void loadCustomProvider().then((view) => {
      if (!live) return;
      setCustomView(view);
    });
    return () => {
      live = false;
    };
  }, [panel, eff.ai_provider]);

  async function saveCustomUrl(url: string): Promise<CustomProviderView> {
    const previousUrl = customView?.url ?? "";
    const next = await saveCustomProviderUrl(url);
    setCustomView(next);
    setCustomConsentOpen(false);
    if (next.url !== previousUrl) {
      setAiModels([]);
      setAiModelsState("idle");
    }
    return next;
  }

  async function saveCustomKey(key: string): Promise<CustomProviderView> {
    const next = await saveCustomProviderKey(key);
    setCustomView(next);
    return next;
  }

  async function revokeCustomKey(): Promise<CustomProviderView> {
    const next = await saveCustomProviderKey(null);
    setCustomView(next);
    setAiModels([]);
    setAiModelsState("idle");
    return next;
  }

  async function acceptCustomConsent() {
    setCustomConsentOpen(false);
    try {
      const view = await saveCustomProviderConsent();
      setCustomView(view);
    } catch {
      setToast(t("settings.ai.customProviderSaveFailed"));
    }
  }

  /** Ask the provider what it publishes. Opens a socket, so it is a user act. */
  function loadAiModels() {
    if (!HAS_TAURI) return;
    setAiModelsState("loading");
    void listProviderModels()
      .then((list) => {
        setAiModels(list.map((m) => m.id));
        setAiModelsState("idle");
      })
      .catch(() => {
        // Reported as a retryable state rather than a toast: the chooser is
        // where the user is looking, and a failed listing is a thing to try
        // again rather than a thing that went wrong elsewhere.
        setAiModels([]);
        setAiModelsState("failed");
      });
  }

  /** Clear the provider, which clears the key and the consent with it. */
  function revokeAiProvider() {
    setAiModels([]);
    setAiModelsState("idle");
    setAiHasKey(false);
    writeDraftPref("ai_provider", null, () => setAiProvider(null));
  }

  const [renameText, setRenameText] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameSaved, setRenameSaved] = useState(false);

  /** Optimistic prefs setter: reflect instantly, persist, revert the one key on
   *  failure. Deliberately NOT named `writePref`: that is the IPC chokepoint in
   *  `lib/prefs.ts`, which is what bumps the shared prefs nonce so EVERY
   *  `usePrefs` consumer (this sheet + the live editor behind it) re-reads disk
   *  truth. This wrapper adds only the optimistic draft and its revert; the
   *  failure path needs no bump because the draft key is dropped, leaving `eff`
   *  back on the unchanged `prefs`. In browser-dev (no Tauri host) the draft-only
   *  path keeps the UI interactive. */
  /**
   * @param onFailed run when the write is REJECTED, after the draft has been
   *   rolled back. Optional, because most rows render straight off `eff` and the
   *   rollback is the whole repair. A row holding its own text state does not:
   *   the zone field kept the value that failed to store while the vault held
   *   the old one, which is the reading its own validation branch was written to
   *   prevent (myne-md/myne#609, found in review).
   */
  function writeDraftPref<K extends keyof PrefsView>(
    key: K,
    value: PrefsView[K],
    persist: () => Promise<void>,
    onFailed?: () => void,
  ) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (!HAS_TAURI) return Promise.resolve();
    return persist().catch(() => {
      setDraft((d) => {
        const next = { ...d };
        delete next[key];
        return next;
      });
      setToast(t("settings.saveSettingError"));
      onFailed?.();
    });
  }

  const wipeRef = useRef<() => void>(() => {});
  wipeRef.current = () => {
    setCurrentPw("");
    setNewPw("");
    setConfirmPw("");
    setPwError(null);
    setPin("");
    setPinError(null);
    setShowQuickUnlockSetup(false);
  };

  // Best-effort secret wipe on unmount (V8 strings are immutable + not
  // zeroizable — the load-bearing zeroize is Rust-side; this drops references).
  useEffect(() => {
    return () => wipeRef.current();
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 1800);
    return () => window.clearTimeout(t);
  }, [toast]);

  // Slide the panel content when drilling between drawer levels: deeper panels
  // enter from the right, going back enters from the left (iOS push/pop feel);
  // AND smoothly animate the sheet's HEIGHT between panels of different length
  // (FLIP: snap to the old height with no transition, reflow, then transition to
  // the new height) so the modal grows/shrinks instead of jumping.
  // `firstRender` skips the very first paint so it rides the Sheet's open anim.
  const scrollRef = useRef<HTMLDivElement>(null);
  // Opening Advanced brings the rows it reveals into view. They render at the very
  // END of the AI panel, so on a phone the group opened entirely below the fold,
  // behind the sheet's bottom edge: the tap changed the chevron and nothing else,
  // which read as "Advanced tıklanmıyor" (owner, 2026-12-04). Scrolling to the end
  // is the whole fix — the content was always there, just out of sight.
  useEffect(() => {
    if (!aiAdvancedOpen) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [aiAdvancedOpen]);
  const prevDepthRef = useRef(PANEL_DEPTH.root);
  const firstRenderRef = useRef(true);
  const prevHeightRef = useRef<number | null>(null);
  const heightSettleRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const depth = PANEL_DEPTH[panel];
    const forward = depth >= prevDepthRef.current;
    prevDepthRef.current = depth;
    const el = scrollRef.current;
    if (!el) return;

    // Natural height of the new panel, capped so a long panel scrolls inside the
    // sheet rather than overflowing it (the sheet itself is maxHeight 88%).
    //
    // Measured with our OWN height released, which is not a detail: a block
    // element's `scrollHeight` never reports less than its `clientHeight`, so a
    // panel that arrives while the element still carries the previous panel's
    // capped height measured THAT height and the sheet could never shrink back.
    // The symptom was a long panel followed by Back leaving Settings expanded at
    // the tall detent (owner, 2026-12-04). `auto` sits in the layout effect, so
    // it is applied and measured before the browser paints.
    const cap = Math.round(window.innerHeight * 0.8);
    const from = firstRenderRef.current ? null : el.getBoundingClientRect().height;
    el.style.transition = "none";
    el.style.height = "auto";
    const target = Math.min(el.scrollHeight, cap);

    if (firstRenderRef.current) {
      firstRenderRef.current = false;
      prevHeightRef.current = target;
      return; // first paint keeps height:auto so it rides the Sheet open anim
    }

    prevHeightRef.current = target;

    // FLIP the height, from the height the element had a moment ago.
    if (heightSettleRef.current !== null) window.clearTimeout(heightSettleRef.current);
    if (from !== null) el.style.height = `${from}px`;
    void el.offsetHeight; // force reflow so the next height change transitions
    el.style.transition = "height var(--duration-slow) var(--ease-emphasized)";
    el.style.height = `${target}px`;
    // Once settled, drop back to auto so intra-panel content changes aren't
    // clipped (a taller panel stays capped + scrolls, so leave it explicit).
    heightSettleRef.current = window.setTimeout(() => {
      if (scrollRef.current && target < cap) scrollRef.current.style.height = "auto";
    }, 300);

    // Slide the content in.
    if (typeof el.animate === "function") {
      el.scrollTop = 0; // each panel is its own screen — start at the top
      // Under RTL a "forward" (deeper) panel enters from the LEFT — flip the axis.
      const enter = (forward ? 22 : -22) * (isRtl() ? -1 : 1);
      el.animate(
        [
          { opacity: 0, transform: `translateX(${enter}px)` },
          { opacity: 1, transform: "translateX(0)" },
        ],
        { duration: motionDurationMs("--duration-base"), easing: motionEasing("--ease-emphasized") },
      );
    }
  }, [panel]);

  /**
   * Apply a built-in appearance.
   *
   * A custom theme OVERRIDES the built-in choice, so picking a built-in one has
   * to revert the palette as well — otherwise this tap would appear to do
   * nothing, the custom vars still winning on every token they define.
   *
   * That revert is a VAULT write, so it goes disk-first, the same ordering
   * `pickCustomTheme` uses and for the same reason: what is on screen must
   * never contradict what `vault.prefs` names, or the next unlock paints back a
   * theme the user just turned off. A failed clear therefore changes nothing
   * and says so, rather than leaving the screen and the disk disagreeing.
   *
   * Only when there IS a selection to clear: an unconditional write would touch
   * vault.prefs on every theme tap for no change at all — and, since nothing is
   * awaited in that case, the common tap stays synchronous.
   */
  async function pickTheme(next: ThemeChoice) {
    if (HAS_TAURI && eff.custom_theme != null) {
      try {
        await setCustomTheme(null);
      } catch {
        setToast(t("settings.saveSettingError"));
        return;
      }
    }
    // #50: DISK FIRST, like the custom-theme write below and like desktop's
    // `AppearancePanel`. This used to paint the new theme, move the selection
    // and write `localStorage` and only THEN fire the `vault.prefs` write with
    // a swallowed rejection — so a failed write left the app looking themed
    // while `vault.prefs` (and therefore sync, backup and the next unlock)
    // still held the old value. The user had no way to know.
    if (HAS_TAURI) {
      try {
        await persistTheme(
          next === "system" ? null : (next as "light" | "dark" | "amoled"),
        );
      } catch {
        setToast(t("settings.saveSettingError"));
        return;
      }
    }
    setChoice(next);
    applyThemeChoice(next);
    clearCustomTheme();
    setDraft((d) => ({ ...d, custom_theme: null }));
    // The pre-unlock boot cache, written only once the vault write has landed
    // — the custom selection deliberately never joins it (see `pickCustomTheme`).
    if (typeof localStorage !== "undefined") localStorage.setItem(THEME_STORAGE_KEY, next);
  }

  /**
   * Apply a custom theme in one tap — no select-then-confirm step.
   *
   * Disk-first, exactly like desktop's `activateCustomTheme`: persist the
   * selection, THEN paint. A crash between the two leaves the vault consistent
   * and only the screen stale, never the reverse.
   *
   * The palette comes from the row's OWN list entry — `themes_list` already
   * decrypted every palette to answer the list, so buying one back with a second
   * read would be a whole extra decrypt for bytes we are holding. (`themes_read`
   * is not even registered on mobile, so it is not an option to reach for.)
   *
   * Neither the palette nor the theme name is written to `localStorage`. That
   * cache keeps the one job it has — the pre-unlock built-in light/dark boot
   * choice — because a plaintext copy of a vault-content palette on a locked
   * device is precisely what `design-notes.md` 2026-07-31 rules out.
   */
  async function pickCustomTheme(entry: CustomThemeEntry) {
    // Browser-dev has no host to persist to; it falls straight through to the
    // paint so the preview stays interactive.
    if (HAS_TAURI) {
      try {
        await setCustomTheme(entry.name);
      } catch {
        setToast(t("settings.customThemes.applyError"));
        return;
      }
    }
    applyCustomTheme(entry.palette);
    setDraft((d) => ({ ...d, custom_theme: entry.name }));
  }

  // Header back button: pop one level up the drawer stack (detail → category →
  // root), wiping any transient secret/confirm state on the way out.
  function goBack() {
    wipeRef.current();
    setConfirmText("");
    setDeleteError(null);
    setRenameText("");
    setPanel((p) => PANEL_PARENT[p]);
  }

  /** Persist the vault icon (vault-icons). `null` clears back to the wordmark.
   *  Goes through `writeDraftPref`, not the `submitRename` shape below it: it
   *  reflects optimistically and reverts THIS key with a toast on failure, which
   *  is why no in-flight/disabled state is needed. The success-path nonce bump
   *  that makes the header and sidebar marks re-read comes from `writePref`
   *  inside `lib/prefs.ts`, one layer down. Re-picking the active glyph is
   *  a no-op. An unrecognized stored name matches no cell and is left alone: the
   *  field is Shared(ScalarLww), so normalizing it here would clobber a newer
   *  client's choice on the next merge. */
  const selectIcon = (name: string | null) => {
    if (name === eff.icon) return;
    writeDraftPref("icon", name, () => setVaultIcon(name));
  };

  // The field shows the SAVED name: entering the panel seeds it from the vault's
  // own label, and a save re-seeds it from the value the pref now holds.
  useEffect(() => {
    if (panel !== "vault") return;
    setRenameText(eff.label ?? "");
  }, [panel, eff.label]);

  async function submitRename() {
    const label = renameText.trim();
    setRenameBusy(true);
    setRenameSaved(false);
    try {
      if (HAS_TAURI) await setVaultLabel(label.length > 0 ? label : null);
      setDraft((d) => ({ ...d, label: label.length > 0 ? label : null }));
      // The notice is the feedback: a toast would say it once and vanish.
      setRenameSaved(true);
    } catch {
      setToast(t("settings.vault.renameError"));
    } finally {
      setRenameBusy(false);
    }
  }

  async function submitSetupPin() {
    setPinError(null);
    if (pin.length < MIN_PIN_LEN) {
      setPinError(t("settings.quickUnlock.errorPinTooShort", { count: MIN_PIN_LEN }));
      return;
    }
    if (!/^\d+$/.test(pin)) {
      setPinError(t("settings.quickUnlock.errorPinNotDigits"));
      return;
    }
    setPinBusy(true);
    try {
      if (HAS_TAURI) await quickUnlockSetupPin(pin);
      setPin("");
      setShowQuickUnlockSetup(false);
      refreshQuStatus();
    } catch (e) {
      const kind = (e as { kind?: string })?.kind;
      setPinError(
        kind === "PinTooShort"
          ? t("settings.quickUnlock.errorPinTooShort", { count: MIN_PIN_LEN })
          : kind === "PinNotDigits"
            ? t("settings.quickUnlock.errorPinNotDigits")
            : t("settings.quickUnlock.setupError"),
      );
    } finally {
      setPinBusy(false);
    }
  }

  async function disableQuickUnlock() {
    setPinBusy(true);
    try {
      if (HAS_TAURI) await quickUnlockDisable();
      refreshQuStatus();
      setShowQuickUnlockSetup(false);
    } catch {
      setToast(t("settings.quickUnlock.turnOffError"));
    } finally {
      setPinBusy(false);
    }
  }

  /** Enable Face ID / Touch ID quick-unlock (replaces a PIN credential — the
   *  device-local blob holds ONE method at a time). Setup only writes the
   *  biometry-gated Keychain item; the OS prompt fires on redeem, not here. */
  async function enableBiometric() {
    if (bioBusy) return;
    setPinError(null);
    setBioBusy(true);
    try {
      if (HAS_TAURI) await quickUnlockSetupBiometric();
      refreshQuStatus();
      setShowQuickUnlockSetup(false);
    } catch (e) {
      const kind = (e as { kind?: string })?.kind;
      setPinError(
        kind === "HardwareUnavailable"
          ? t("settings.quickUnlock.biometricUnavailable", { method: biometric })
          : kind === "BiometricAuthFailed"
            ? t("settings.quickUnlock.biometricAuthFailed", { method: biometric })
            : t("settings.quickUnlock.setupError"),
      );
    } finally {
      setBioBusy(false);
    }
  }

  /** Turn the biometric toggle off in place (stay on the panel — unlike the
   *  PIN "Turn off" button, a toggle flip shouldn't navigate away). */
  async function disableBiometric() {
    if (bioBusy) return;
    setPinError(null);
    setBioBusy(true);
    try {
      if (HAS_TAURI) await quickUnlockDisable();
      refreshQuStatus();
    } catch {
      setPinError(t("settings.quickUnlock.turnOffError"));
    } finally {
      setBioBusy(false);
    }
  }

  async function submitChangePassword() {
    setPwError(null);
    const cur = currentPw;
    const nw = newPw;
    const cf = confirmPw;
    if (nw.length < 12) {
      setPwError(t("settings.vault.changePasswordError.weakNewPassword"));
      return;
    }
    if (nw !== cf) {
      setPwError(t("settings.vault.newPasswordMismatch"));
      return;
    }
    if (nw === cur) {
      setPwError(t("settings.vault.samePassword"));
      return;
    }
    setPwBusy(true);
    try {
      if (HAS_TAURI) await changePassword(cur, nw);
      wipeRef.current();
      setPwBusy(false);
      setToast(t("settings.vault.passwordChangedToast"));
      setPanel("vault");
    } catch (raw) {
      const e = raw as VaultChangePasswordError;
      switch (e.kind) {
        case "InvalidCredentialOrVault":
          // LITERAL compound (decisions.md 2026-05-02 + 2026-05-06): a single
          // non-distinguishing leg — never collapse to "wrong password" alone.
          // Load-bearing: kept inline, NOT routed through i18n.
          setPwError("Wrong current password or vault file is corrupted.");
          break;
        case "WeakNewPassword":
          setPwError(t("settings.vault.changePasswordError.weakNewPassword"));
          break;
        case "SamePasswordRejected":
          setPwError(t("settings.vault.samePassword"));
          break;
        case "InvalidVaultMeta":
          setPwError(t("common.vaultfileisunreadablerestorefromabackup"));
          break;
        case "IoError":
          setPwError(ioBanner(e.detail.io_error_kind));
          break;
        case "VaultMetaChangedExternally":
        case "VaultLockedDuringChange":
          // Slot dropped during the change — force a relock.
          wipeRef.current();
          onLock();
          return;
        default:
          setPwError(t("settings.vault.genericChangeError"));
      }
      setPwBusy(false);
    }
  }

  const canDelete = confirmText.trim().toUpperCase() === "DELETE";

  async function submitDelete() {
    if (!canDelete || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      // Id-targeted erase (SYNC-6), and the id is REQUIRED since
      // myne-md/myne#476, the same contract `AccountPanel` has held on desktop
      // since #250. An unresolved target means we do not know which vault the
      // user is looking at, and this button is irreversible. Refuse, do not
      // guess: this prop is optional, so before the signature change it was
      // passed straight through as `undefined` and the backend answered with a
      // deserialization rejection the catch below reported as a delete failure.
      if (vaultId == null) {
        // Refuse quietly rather than with `deleteVault.deleteError`, which reads
        // "Couldn't fully delete the vault. Please try again." Nothing was
        // attempted, so it misdescribes what happened, and "try again" is advice
        // that cannot work while the id is unresolved. The window is real rather
        // than purely defensive: `EditorFlow` resolves `activeVaultId()`
        // asynchronously on the post-reload entry, so this prop is briefly
        // undefined there.
        if (import.meta.env.DEV) {
          // eslint-disable-next-line no-console
          console.warn("[SettingsSheet] vault_delete refused: no resolved vault id");
        }
        setDeleteBusy(false);
        return;
      }
      if (HAS_TAURI) await deleteVault(vaultId);
      onDeleteVaultSuccess();
    } catch {
      setDeleteError(t("settings.deleteVault.deleteError"));
      setDeleteBusy(false);
    }
  }

  // ── Sheet header (title + back/close) ──────────────────────────────────────
  // The delete/removal panel's header is the action's own heading, and for a
  // member that is the member sentence rather than "Delete vault" (audit K2-i):
  // the owner heading names a destruction a member cannot perform.
  const headerTitle =
    panel === "delete-vault" && member
      ? t("settings.deleteVault.memberHeading")
      : t(PANEL_TITLE[panel]);

  return (
    <Sheet
      onClose={onClose}
      style={{ maxHeight: "88%", display: "flex", flexDirection: "column", overflow: "hidden" }}
      // The AI introduction pins its two answers to the bottom of this sheet.
      // The clearance is the footer's own height (space-3 above, a 44 button,
      // space-1 below), so a focused row above it is never scrolled underneath
      // (WCAG 2.2 AA 2.4.11).
      scrollPaddingBottom={
        panel === "ai" ? "calc(var(--space-3) + 44px + var(--space-1))" : undefined
      }
    >
      {(close) => (
        <>
      {/* Header: back, title, Done. A GRID with equal side columns, so the
          title stays centred once a label is wider than the old hard `width: 60`
          — 60px is not a width a localised label has, and Portuguese
          "Concluído" overran it. Each slot is a MINIMUM of 60 that grows. */}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(60px, 1fr) minmax(0, auto) minmax(60px, 1fr)", alignItems: "center", padding: "2px 2px 12px" }}>
        {panel === "root" ? (
          <span />
        ) : (
          <button
            onClick={goBack}
            // Icon-only: the chevron is the whole control, so without this it
            // is announced as "button" and nothing else — on the only way back
            // out of a settings sub-panel (myne-md/myne#775). WCAG 2.2 AA
            // 4.1.2, which `PRODUCT.md` commits to.
            aria-label={t("common.back")}
            style={{
              justifySelf: "start",
              display: "flex",
              alignItems: "center",
              gap: 3,
              border: "none",
              background: "transparent",
              color: "var(--accent)",
              fontSize: 15,
              fontWeight: 500,
              cursor: "pointer",
              padding: 0,
              minWidth: 60,
            }}
          >
            <Icon name="chevron-left" size={18} color="var(--accent)" strokeWidth={2} flip />
          </button>
        )}
        <div data-testid="settings.panel-title" style={{ fontSize: 17, fontWeight: 600, color: "var(--fg-1)", textAlign: "center", overflowWrap: "anywhere" }}>{headerTitle}</div>
        <button
          onClick={close}
          style={{
            justifySelf: "end",
            // Sized to the label, floored at the old 60px; `nowrap` so the fix
            // cannot turn into two lines.
            minWidth: 60,
            whiteSpace: "nowrap",
            textAlign: "end",
            border: "none",
            background: "transparent",
            color: "var(--accent)",
            fontSize: 15,
            fontWeight: 600,
            cursor: "pointer",
            padding: 0,
          }}
        >
          {t("common.done")}
        </button>
      </div>

      {/* The scroller runs to the CARD's edge, not to its text column: with the
          card's 18px padding on this box, the scrollbar was drawn inside the
          text and floated 18px off the screen edge (owner, 2026-12-04: "scrollbar
          içeri taşmış ... direkt scrollbar kenarda olmalı"). `marginInline: -18`
          takes the box out to the card edge; the padding comes back inside so
          the rows keep their inset. */}
      <div ref={scrollRef} style={{ overflowY: "auto", minHeight: 0, marginInline: -18, paddingInline: 18 }}>
        {panel === "root" && (
          <>
            <SectionLabel mt={6}>{t("settings.sectionOptions")}</SectionLabel>
            <Group>
              {/* Category ORDER and NAMES mirror the desktop rail (myne-md/myne#880
                  task 12): the shared categories run in the desktop's order
                  (account, privacy, sync, editor, appearance, about, and ai last,
                  where desktop keeps it in the developer group), and each uses the
                  desktop panel's own `settings.shell.panels.*` key. Two categories
                  are mobile-only and carry their own names: `vault` is the
                  vault-scoped group desktop keeps inside Account, promoted to a
                  root category because a phone's drill-down stack has no second
                  scroll region to put a heading in, and `data` is the export and
                  attachment surface with no desktop counterpart. */}
              <CategoryRow first glyph="account" label={t("settings.shell.panels.account")} onClick={() => setPanel("account")} />
              <CategoryRow
                glyph="vault"
                label={t("settings.shell.panels.vault")}
                value={vaultDisplayLabel(eff.label)}
                testId="settings.category-vault"
                onClick={() => setPanel("vault")}
              />
              <CategoryRow
                glyph="privacy"
                label={t("settings.shell.panels.privacy")}
                onClick={() => setPanel("privacy")}
              />
              <CategoryRow glyph="sync" label={t("settings.shell.panels.sync")} value={syncSummary(syncStatus, t)} onClick={() => setPanel("sync")} />
              <CategoryRow glyph="editor" label={t("settings.shell.panels.editor")} onClick={() => setPanel("editor")} />
              <CategoryRow glyph="appearance" label={t("settings.shell.panels.appearance")} onClick={() => setPanel("appearance")} />
              <CategoryRow glyph="data" label={t("settings.shell.panels.data")} onClick={() => setPanel("data")} />
              <CategoryRow glyph="about" label={t("settings.shell.panels.about")} value={__APP_VERSION__} onClick={() => setPanel("about")} />
              {/* Desktop rail order: About, then Diagnostics. The glyph is this
                  sheet's own drawing (`CAT_GLYPH`) of the desktop's `circle-help`;
                  names, order and grouping are what the two clients share. */}
              <CategoryRow glyph="diagnostics" label={t("settings.shell.panels.diagnostics")} onClick={() => setPanel("diagnostics")} />
              {/* Value column carries the CURRENT state rather than a badge:
                  "Off" is the shipped default and the honest thing to show, and
                  a named provider tells the user where their notes would go
                  without opening the panel. */}
              <CategoryRow
                glyph="ai"
                label={t("settings.shell.panels.ai")}
                value={aiSummary(eff, t)}
                testId="settings.category-ai"
                onClick={() => setPanel("ai")}
              />
            </Group>

            <button
              onClick={onLock}
              style={{
                marginTop: 20,
                width: "100%",
                height: 48,
                border: "1px solid var(--line-1)",
                borderRadius: 10,
                background: "var(--bg-1)",
                color: "var(--danger)",
                fontFamily: "var(--font-sans)",
                fontSize: 16,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {t("commands.actions.lockVault.label")}
            </button>


          </>
        )}

        {/* Account holds the vault's one irreversible action. The vault-scoped
            controls moved to their own `vault` category (myne-md/myne#880 task
            12), and the destructive erase stays under Account rather than beside
            them, so a rename and an erase do not read as one group on a phone's
            single scroll. Desktop draws the danger zone as its own topic of the
            Vault panel (decisions/ui/0679, 0693), where a topic strip already
            keeps the two apart; a phone's drill-down has no second level to do
            that with, which is why the two clients place it differently. */}
        {panel === "account" && (
          <div style={PANEL_STACK}>
            {/* The account panel had NOTHING but the delete button (owner,
                2026-12-04: "account kısmı komple yok"). Desktop's Account panel
                is the account NUMBER plus the vaults this device groups under it;
                both halves are readable on this client and both are here now. The
                number is the code another device needs when it joins, so a phone
                that could not show it made the user go to a computer for a code
                they were holding in their hand. */}
            <SectionLabel>{t("common.accountnumber")}</SectionLabel>
            <Group>
              <Row first testId="settings.account-number">
                <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  {/* **The display form, not the derived value** (owner,
                      2026-12-04: the number in this block is wrong). The command
                      answers the canonical 20-character body, and this row
                      printed it raw: no `MY-` prefix, no groups, so the code the
                      user reads out to another device was not the code that
                      device accepts. `formatPersonAccountNumber` is the one place
                      the grouping lives (it is idempotent on a display form, so a
                      backend that ever answers the formatted string still lands
                      here correctly), and the canon's signature treatment —
                      non-breaking hyphens, `user-select: all`, slashed zero —
                      comes with `.t-account-number`. */}
                  {accountNumber === null ? (
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--text-md)", color: "var(--fg-1)", letterSpacing: "var(--tracking-wide)" }} data-testid="settings.account-number.value">
                      {t("settings.account.numberEmpty")}
                    </span>
                  ) : (
                    <span className="t-account-number" style={{ fontSize: "var(--text-md)", color: "var(--fg-1)" }} data-testid="settings.account-number.value">
                      {formatPersonAccountNumber(accountNumber)}
                    </span>
                  )}
                  <span style={{ fontSize: 13, color: "var(--fg-3)", lineHeight: 1.4 }}>
                    {accountLoad === "failed"
                      ? t("settings.account.numberUnavailable")
                      : t("settings.account.numberHelper")}
                  </span>
                </div>
                {accountNumber !== null && (
                  <button
                    type="button"
                    data-testid="settings.account-number.copy"
                    aria-label={t("settings.account.copyAccountNumber")}
                    onClick={() => {
                      void copyAccountNumber(accountNumber).then((done) => {
                        if (done) window.setTimeout(() => setAccountCopied(false), 1600);
                        setAccountCopied(done);
                      });
                    }}
                    style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, minWidth: 44, minHeight: 44, border: "none", background: "transparent", color: accountCopied ? "var(--success)" : "var(--accent)", cursor: "pointer", flexShrink: 0 }}
                  >
                    <Icon name={accountCopied ? "check" : "copy"} size={18} />
                    <span className="visually-hidden" role="status">{accountCopied ? t("settings.account.numberCopied") : ""}</span>
                  </button>
                )}
              </Row>
            </Group>

            <SectionLabel>{t("settings.account.vaultsLabel")}</SectionLabel>
            <Group>
              {vaultRows.length === 0 ? (
                <Row first>
                  <span style={{ fontSize: 15, color: "var(--fg-3)" }}>{t("settings.account.vaultsHelperShort")}</span>
                </Row>
              ) : (
                vaultRows.map((row, index) => (
                  <Row key={row.id} first={index === 0} testId="settings.account-vault">
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                      <VaultMark icon={row.icon} size={26} radius={6} />
                      <span style={{ ...rowLabel, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {row.label ?? t("settings.account.unknownVault")}
                      </span>
                    </div>
                    {row.current && (
                      <span style={{ fontSize: 13, color: "var(--fg-3)" }}>{t("settings.account.currentVault")}</span>
                    )}
                  </Row>
                ))
              )}
            </Group>
            <PanelHint>{t("settings.account.devicesNote")}</PanelHint>

            <SectionLabel>{t("settings.vault.dangerZoneHeading")}</SectionLabel>
            <button
              onClick={() => setPanel("delete-vault")}
              data-testid="settings.account.delete-vault"
              style={{
                width: "100%",
                height: 48,
                border: "1px solid color-mix(in srgb, var(--danger) 25%, transparent)",
                borderRadius: 10,
                background: "var(--danger-soft)",
                color: "var(--danger)",
                fontFamily: "var(--font-sans)",
                fontSize: 15,
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {member ? t("settings.deleteVault.memberSubmit") : t("settings.deleteVault.heading")}
            </button>
          </div>
        )}

        {panel === "vault" && (
          <div style={{ marginTop: 4 }}>
            <Group>
              {/* A field, not a drill-down, as on desktop: a name is one line, and
                  the panel hid the sentence about other devices. */}
              <div style={{ padding: "12px 14px" }} data-testid="settings.vault-name">
                <div style={{ fontSize: 16, color: "var(--fg-1)" }}>{t("settings.panelTitle.vaultName")}</div>
                <div style={{ fontSize: 12, color: "var(--fg-3)", marginTop: 2, lineHeight: 1.4 }}>
                  {t("settings.vault.vaultLabelHelper")}
                </div>
                <div style={{ marginTop: 10 }}>
                  <SheetInput
                    value={renameText}
                    onChange={setRenameText}
                    placeholder={t("settings.vault.vaultLabelPlaceholder")}
                  />
                </div>
                <div style={{ marginTop: 10 }}>
                  <Button onClick={() => void submitRename()} disabled={renameBusy}>
                    {t("settings.vault.vaultLabelSave")}
                  </Button>
                </div>
                {renameSaved && (
                  <div
                    role="status"
                    data-testid="settings.vault-rename-notice"
                    style={{ marginTop: 10, fontSize: 12, lineHeight: 1.5, color: "var(--fg-3)" }}
                  >
                    {t("settings.vault.vaultLabelRenameNotice")}
                  </div>
                )}
              </div>
              {/* A member vault has no owner vault password: the owner's
                  Change password row is replaced by the member unlock settings
                  (persistent device password plus optional PIN/biometric fast
                  slot), matching the desktop Vault panel (myne-md/myne#31). */}
              {member ? (
                <div style={{ padding: "12px 14px", borderTop: "1px solid var(--line-1)" }}>
                  <MemberUnlockBlock />
                </div>
              ) : (
                <Row onClick={() => setPanel("change-password")}>
                  <span style={rowLabel}>{t("common.changepassword")}</span>
                  <RowChevron />
                </Row>
              )}
              {/* Quick unlock is ONE row with a switch and its setup inline beneath
                  it, the shape the desktop panel has. It was a drill-down whose
                  panel asked for the PIN twice: the same setting cost two gestures
                  here and one there, and the second field existed nowhere else in
                  the product. */}
              <ToggleRow
                testId="settings.quick-unlock-row"
                title={t("settings.quickUnlock.title")}
                subtitle={
                  quStatus?.configured
                    ? t("settings.quickUnlock.helperConfigured", {
                        method: quStatus.method === "biometric" ? biometric : t("settings.quickUnlock.methodPin"),
                      })
                    : t("settings.quickUnlock.helperNotConfigured")
                }
                on={quStatus?.configured === true || showQuickUnlockSetup}
                disabled={pinBusy || bioBusy}
                onToggle={() => {
                  setPinError(null);
                  const turningOff = quStatus?.configured === true || showQuickUnlockSetup;
                  if (!turningOff) {
                    setShowQuickUnlockSetup(true);
                    return;
                  }
                  setShowQuickUnlockSetup(false);
                  if (quStatus?.configured === true) {
                    void (quStatus.method === "biometric" ? disableBiometric() : disableQuickUnlock());
                  }
                }}
              />
            </Group>

            {pinError !== null && (quStatus?.configured === true || !showQuickUnlockSetup) && (
              <Banner kind="danger" style={{ marginTop: 10 }}>
                {pinError}
              </Banner>
            )}

            {/* The setup the switch opens, inline under its row: one PIN field (the
                desktop panel asks once), the Set PIN button, and the platform's
                biometric button when this device has a provider. */}
            {showQuickUnlockSetup && quStatus?.configured !== true && (
              <div style={{ marginTop: 12, padding: "0 2px" }}>
                {pinError !== null && (
                  <Banner kind="danger" style={{ marginBottom: 10 }}>
                    {pinError}
                  </Banner>
                )}
                <SheetInput
                  type="password"
                  inputMode="numeric"
                  value={pin}
                  onChange={setPin}
                  placeholder={t("settings.quickUnlock.pinPlaceholder", { count: MIN_PIN_LEN })}
                />
                <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                  <Button onClick={() => void submitSetupPin()} disabled={pinBusy}>
                    {t("settings.quickUnlock.setPin")}
                  </Button>
                  {!isAndroid && (
                    <Button variant="secondary" onClick={() => void enableBiometric()} disabled={bioBusy} data-testid="settings.quick-unlock-setup-biometric">
                      {t("settings.quickUnlock.useBiometric", { method: biometric })}
                    </Button>
                  )}
                </div>
                <div style={{ marginTop: 10, fontSize: 13, lineHeight: 1.5, color: "var(--fg-3)" }} data-testid="settings.quick-unlock-pin-setup">
                  {t("settings.quickUnlock.pinSetupHelper")}
                </div>
              </div>
            )}

            {/* Vault icon (vault-icons) — the switcher/header glyph. Inline
                rather than a drill-down panel: it is a one-tap terminal choice
                with instant read-back, unlike the rename above it, which needs a
                field, a keyboard and an explicit save. Same control as desktop's
                Account panel, so the two settings screens stay diff-able. */}
            <FieldLabel mt={18}>{t("settings.vault.vaultIconLabel")}</FieldLabel>
            <div
              role="radiogroup"
              aria-label={t("settings.vault.vaultIconLabel")}
              data-testid="settings.icon-picker"
              style={ICON_GRID_STYLE}
            >
              <button
                type="button"
                role="radio"
                aria-checked={eff.icon === null}
                aria-label={t("settings.vault.vaultIconDefault")}
                data-testid="settings.icon-option"
                data-icon-name="default"
                onClick={() => selectIcon(null)}
                style={{ ...ICON_BTN_STYLE, borderColor: eff.icon === null ? "var(--accent)" : "var(--line-2)" }}
              >
                <MyneMark size={22} radius={4} />
              </button>
              {FOLDER_ICON_NAMES.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="radio"
                  aria-checked={eff.icon === name}
                  aria-label={name}
                  data-testid="settings.icon-option"
                  data-icon-name={name}
                  onClick={() => selectIcon(name)}
                  style={{ ...ICON_BTN_STYLE, borderColor: eff.icon === name ? "var(--accent)" : "transparent" }}
                >
                  <FolderGlyph name={name} size={22} />
                </button>
              ))}
            </div>
          </div>
        )}

        {panel === "appearance" && (
          <div style={PANEL_STACK}>
            <div style={{ padding: "12px 14px", border: "1px solid var(--line-1)", borderRadius: 10, background: "var(--bg-1)" }}>
              <div style={{ fontSize: 16, marginBottom: 10, color: "var(--fg-1)" }}>{t("settings.appearance.themeLabel")}</div>
              {/* A segmented control: localisation owns the labels, so a long
                  one is handled by LAYOUT. `flex: 1` without `nowrap` let one
                  label wrap and tower over its siblings; now every label stays
                  on one line, no segment shrinks below it (`minWidth`), and the
                  row scrolls instead of stacking. */}
              <div style={{ display: "flex", gap: 4, background: "var(--bg-2)", border: "1px solid var(--line-1)", borderRadius: 8, padding: 3, overflowX: "auto" }}>
                {THEME_CHOICES.map((c) => {
                  const on = choice === c.key;
                  return (
                    <div
                      key={c.key}
                      {...tappable({ onActivate: () => void pickTheme(c.key), pressed: on })}
                      style={{
                        flex: 1,
                        minWidth: "max-content",
                        whiteSpace: "nowrap",
                        textAlign: "center",
                        padding: "8px 6px",
                        borderRadius: 6,
                        fontSize: 13,
                        cursor: "pointer",
                        background: on ? "var(--bg-1)" : "transparent",
                        border: on ? "1px solid var(--line-1)" : "1px solid transparent",
                        fontWeight: on ? 600 : 400,
                        color: on ? "var(--fg-1)" : "var(--fg-2)",
                      }}
                    >
                      {t(c.labelKey)}
                    </div>
                  );
                })}
              </div>
            </div>
            {/* Only when there IS one (owner, 2026-11-08): themes are authored on
                a computer, so an empty block here was three lines of apology for
                an absence. */}
            {customThemes.length > 0 && (
              <CustomThemesBlock
                entries={customThemes}
                selected={eff.custom_theme}
                onPick={(entry) => void pickCustomTheme(entry)}
              />
            )}
            <LanguageBlock />
            <SegmentBlock
              label={t("settings.typography.textSizeLabel")}
              options={["sm", "md", "lg", "xl"]}
              labels={[t("settings.appearance.sizeS"), t("settings.appearance.sizeM"), t("settings.appearance.sizeL"), t("settings.appearance.sizeXL")]}
              value={eff.editor_text_size ?? "md"}
              onPick={(v) => writeDraftPref("editor_text_size", v, () => setEditorTextSize(v))}
            />
            <SegmentBlock
              label={t("settings.appearance.editorFont")}
              options={["mono", "sans"]}
              labels={[t("editor.typography.font.mono"), t("editor.typography.font.sans")]}
              value={eff.editor_font_family ?? "mono"}
              onPick={(v) => writeDraftPref("editor_font_family", v, () => setEditorFontFamily(v))}
            />
            <SegmentBlock
              label={t("settings.typography.lineSpacingLabel")}
              options={["tight", "normal", "relaxed"]}
              labels={[t("editor.typography.lineSpacing.tight"), t("editor.typography.lineSpacing.normal"), t("editor.typography.lineSpacing.relaxed")]}
              value={eff.editor_line_spacing ?? "normal"}
              onPick={(v) => writeDraftPref("editor_line_spacing", v, () => setEditorLineSpacing(v))}
            />
            <Group>
              <ToggleRow
                first
                title={t("settings.appearance.showEditTimesLabel")}
                subtitle={t("settings.appearance.showEditTimesSubtitle")}
                on={eff.show_note_timestamps}
                onToggle={() => writeDraftPref("show_note_timestamps", !eff.show_note_timestamps, () => setShowNoteTimestamps(!eff.show_note_timestamps))}
              />
            </Group>
            {/* Colour groups used to sit here (myne-md/myne#727, writable since
                myne-md/myne#880). They are a GRAPH fact, not an appearance one, so
                they moved to the graph screen's own settings sheet (owner,
                2026-12-04: "color groups gibi graph related şeyler bence graph
                ekranında bir ayarlar tuşu ile açılan bir bottom shette olmalı"). */}
          </div>
        )}

        {panel === "editor" && (
          <div style={PANEL_STACK}>
            <SegmentBlock
              label={t("settings.viewMode.label")}
              options={["live", "reading", "source"]}
              labels={[t("settings.viewMode.optionLive"), t("settings.viewMode.optionReading"), t("settings.viewMode.optionSource")]}
              value={eff.editor_default_view_mode ?? "live"}
              onPick={(v) => writeDraftPref("editor_default_view_mode", v, () => setEditorDefaultViewMode(v))}
            />
            <Group>
              {/* myne-md/myne#880: gated, not hidden. `spell_enabled` was
                  written here and read by nothing on this client, because
                  `editor-host.ts` installs no `spell` slot and no squiggle can
                  be drawn. The row stays so the absence is STATED rather than
                  silent: the switch is disabled and the helper sentence names
                  the reason, and both read the one predicate in
                  `lib/spellSupport`. */}
              <ToggleRow
                first
                testId="settings.spell-row"
                title={t("settings.spell.label")}
                subtitle={t(spellAvailable ? "settings.spell.helper" : "settings.spell.mobileUnavailable")}
                disabled={!spellAvailable}
                // Unset is OFF here too, matching the desktop row and the
                // editor gate (review of hand-test sweep, 2026-12-01).
                on={eff.spell_enabled ?? false}
                onToggle={() => writeDraftPref("spell_enabled", !(eff.spell_enabled ?? false), () => setSpellEnabled(!(eff.spell_enabled ?? false)))}
              />
              <ToggleRow
                title={t("settings.lineNumbers.label")}
                on={eff.editor_line_numbers ?? false}
                onToggle={() => writeDraftPref("editor_line_numbers", !(eff.editor_line_numbers ?? false), () => setEditorLineNumbers(!(eff.editor_line_numbers ?? false)))}
              />
              <ToggleRow
                title={t("settings.focusMode.typewriterLabel")}
                subtitle={t("settings.focusMode.typewriterHelperMobile")}
                on={eff.editor_focus_typewriter ?? false}
                onToggle={() => writeDraftPref("editor_focus_typewriter", !(eff.editor_focus_typewriter ?? false), () => setEditorFocusTypewriter(!(eff.editor_focus_typewriter ?? false)))}
              />
              <ToggleRow
                title={t("settings.focusMode.dimAria")}
                on={eff.editor_focus_dim_inactive ?? false}
                onToggle={() => writeDraftPref("editor_focus_dim_inactive", !(eff.editor_focus_dim_inactive ?? false), () => setEditorFocusDimInactive(!(eff.editor_focus_dim_inactive ?? false)))}
              />
              <ToggleRow
                title={t("settings.archive.label")}
                subtitle={t("settings.archive.helper")}
                on={!(eff.archive_disabled ?? false)}
                onToggle={() => {
                  const nextDisabled = !(eff.archive_disabled ?? false);
                  writeDraftPref("archive_disabled", nextDisabled, () => setArchiveDisabled(nextDisabled));
                }}
              />
            </Group>
            {/* Date & time (myne#279, reached mobile in myne-md/myne#609). In
                the Editor panel, matching the desktop, where the same three rows
                live in `EditorPanel`. Two of them arrive by sync and are here so
                the phone can change them; the third, the zone, is device-local
                and this is the ONLY place it can be set at all. */}
            <DateTimeBlock
              dateFormat={asDateFormat(eff.date_format)}
              timeFormat={asTimeFormat(eff.time_format)}
              timezone={eff.timezone ?? ""}
              onDate={(v) => writeDraftPref("date_format", v, () => setDateFormat(v))}
              onTime={(v) => writeDraftPref("time_format", v, () => setTimeFormat(v))}
              onZone={(v, onFailed) => writeDraftPref("timezone", v, () => setTimezone(v), onFailed)}
            />
            {/* MYND-555: the format-bar layout editor is its own panel — it is a
                12-row reorder/hide list, too tall to inline under the toggles. */}
            <Group>
              <Row first onClick={() => setPanel("format-bar")} testId="settings.format-bar-row">
                <span style={rowLabel}>{t("settings.toolbarCustomize.label")}</span>
                <RowChevron />
              </Row>
            </Group>
            {/* Periodic notes (myne#177, reached mobile in myne-md/myne#880).
                In the Editor panel, matching the desktop, where the same block
                lives in `EditorPanel`. Before this the phone resolved a daily,
                weekly or monthly note's folder, title format and template out of
                `vault.prefs` and could author none of them, so it filed its notes
                by a configuration only a computer could set. */}
            <SectionLabel mt={22}>{t("common.periodicnotes")}</SectionLabel>
            <PeriodicNotesBlock prefs={eff} onToast={setToast} />
          </div>
        )}

        {panel === "format-bar" && (
          <FormatBarPanel
            order={eff.editor_toolbar_order}
            hidden={eff.editor_toolbar_hidden}
            onOrder={(next) => writeDraftPref("editor_toolbar_order", next, () => setEditorToolbarOrder(next))}
            onHidden={(next) => writeDraftPref("editor_toolbar_hidden", next, () => setEditorToolbarHidden(next))}
          />
        )}

        {panel === "privacy" && (
          <div style={PANEL_STACK}>
            <Group>
              <ToggleRow
                first
                title={t("settings.privacy.screenCaptureLabel")}
                subtitle={t("settings.privacy.screenCaptureSubtitle")}
                on={eff.screen_capture_protection}
                onToggle={() => writeDraftPref("screen_capture_protection", !eff.screen_capture_protection, () => setScreenCaptureProtection(!eff.screen_capture_protection))}
              />
              {/* On-device voice-to-text (MYND-563; opt-out, default on). The
                  transcribe command re-reads this host-side, so the toggle only
                  governs whether the feature runs + shows. */}
              <ToggleRow
                title={t("settings.transcription.label")}
                subtitle={t("settings.transcription.helper")}
                on={eff.transcription_enabled}
                onToggle={() => writeDraftPref("transcription_enabled", !eff.transcription_enabled, () => setTranscriptionEnabled(!eff.transcription_enabled))}
                testId="settings.transcription-toggle"
              />
            </Group>
            {/* Directly after screen-capture protection rather than beside the
                lock timers (myne-md/myne#411): both answer the same question,
                which is what somebody holding this phone can see. Its own card
                because its two bounds are always-visible sentences under the
                row, not a subtitle. See the block for why they are not behind
                a chevron. */}
            <HideVaultNamesBlock />
            <SegmentBlock
              label={t("settings.privacy.autoLockAfter")}
              options={[60, 300, 900, 1800, 3600]}
              labels={[t("settings.privacy.autoLock1m"), t("settings.privacy.autoLock5m"), t("settings.privacy.autoLock15m"), t("settings.privacy.autoLock30m"), t("settings.privacy.autoLock1h")]}
              value={eff.auto_lock_seconds ?? 300}
              onPick={(v) => writeDraftPref("auto_lock_seconds", v, () => setAutoLockTimeout(v))}
            />
            {/* Quick unlock moved to the `vault` category (myne-md/myne#880 task
                12): it is a vault-scoped control like the password beside it, and
                desktop groups it the same way. It is not duplicated here. */}
            {/* Reminders live here rather than in a rail entry of their own:
                the rail is governance-locked, and what this block has to say —
                that reminder times leave the encrypted vault, and how precisely
                this phone will deliver them — is a privacy statement before it
                is a preference (MYND-619 tasks 6 + 8). The switch owns the
                section heading; the precise-delivery row sits under it and
                renders nothing at all on a platform with no such permission. */}
            <ReminderSwitchBlock
              enabled={eff.reminders_enabled}
              horizonDays={eff.reminder_horizon_days}
              showText={eff.reminder_show_text}
              onEnabledChange={(next) =>
                writeDraftPref("reminders_enabled", next, () => setRemindersEnabled(next))
              }
              onHorizonChange={(next) =>
                writeDraftPref("reminder_horizon_days", next, () => setReminderHorizonDays(next))
              }
              onShowTextChange={(next) =>
                writeDraftPref("reminder_show_text", next, () => setReminderShowText(next))
              }
            />
            {/* Gated on the same predicate as the horizon line (myne#508).
                It offers to make delivery precise, and asks Android for the
                exact-alarm special access to do it, for a pass that has no
                caller: nothing is scheduled, so there is no imprecision to fix
                and no reason to request a permission Google requires a Play
                Console declaration for. One predicate gates every claim this
                screen makes about an operating system delivering anything. */}
            {eff.reminders_enabled && remindersReachTheOs() && <ExactAlarmBlock />}
          </div>
        )}

        {panel === "data" && (
          <div style={PANEL_STACK}>
            <Group>
              <ToggleRow
                first
                title={t("settings.attachmentCompression.label")}
                subtitle={t("settings.attachmentCompression.helper")}
                on={eff.attachment_compression_enabled}
                onToggle={() => writeDraftPref("attachment_compression_enabled", !eff.attachment_compression_enabled, () => setAttachmentCompressionEnabled(!eff.attachment_compression_enabled))}
                testId="settings.attachment-compression"
              />
            </Group>
            <Group>
              <Row first onClick={exporting ? undefined : () => void runExport()}>
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span style={rowLabel}>{t("settings.data.exportToMarkdown")}</span>
                  <span style={{ fontSize: 13, color: "var(--fg-3)" }}>
                    {t("settings.data.exportToMarkdownSubtitle")}
                  </span>
                </div>
                {exporting ? <Spinner size={18} /> : <RowChevron />}
              </Row>
            </Group>
            {/* Attachment image OCR (MYND-441, switchable on this client since
                myne-md/myne#880). DEVICE-LOCAL: OCR runs in-process on the phone
                that imports the image, so the device paying the compute cost owns
                the switch, and the import path already reads the pref to select
                the extractor. In this panel rather than under AI: OCR is search
                correctness, not an AI feature. */}
            <div style={{ marginTop: "var(--space-5)" }}>
              <AttachmentOcrBlock enabled={eff.attachment_ocr_enabled} />
            </div>
          </div>
        )}

        {panel === "ai" && (
          <AiPanel
            prefs={eff}
            hasKey={aiHasKey}
            models={aiModels}
            modelsState={aiModelsState}
            customView={customView}
            onEnabled={(on) => writeDraftPref("ai_enabled", on, () => setAiEnabled(on))}
            onProvider={(wire) => {
              // **Only when the selection ACTUALLY changes.** The host clears
              // the key and the model on a change, so resetting the local view
              // mirrors it. But the "approve sending on this phone" row calls
              // this with the provider that is already selected, and on that
              // path nothing is cleared host-side: resetting anyway made a
              // phone that inherited a key report "no key stored", offer "Save
              // key" instead of "Replace key", and hide the model chooser that
              // every request needs. The re-read that would correct it is keyed
              // on `eff.ai_provider`, which by definition did not move.
              if (wire !== eff.ai_provider) {
                setAiModels([]);
                setAiModelsState("idle");
                setAiHasKey(false);
              }
              if (wire !== "custom") {
                setCustomView(null);
                setCustomConsentOpen(false);
              }
              if (wire === null) {
                writeDraftPref("ai_provider", null, () => setAiProvider(null));
                return;
              }
              if (wire === "custom") {
                setAiConsentFor(null);
                writeDraftPref("ai_provider", "custom", () => setAiProvider("custom"));
                return;
              }
              // **The consent screen, unless THIS DEVICE has already approved
              // this provider.** The comparison is against the local consent
              // rather than against "has a consent": an approval recorded for a
              // different recipient is not transferable, which is why the field
              // stores a provider NAME and why the host compares it for
              // equality rather than reading a boolean.
              //
              // A vault configured on a laptop arrives here with the provider,
              // the model and the key already set and `ai_provider_consent`
              // empty, because myne-md/myne#456 made that field device-local.
              // This branch is what that change exists for.
              if (consentIsDeviceScoped(eff.ai_provider_consent, wire)) {
                writeDraftPref("ai_provider", wire, () => setAiProvider(wire));
                return;
              }
              setAiConsentFor(wire);
            }}
            onKey={(key) => {
              // Optimistic, like every other write here, but on a value the
              // draft cannot hold: there is no `ai_provider_key` in `PrefsView`.
              // So the optimism is the has-key boolean, and a failed write
              // reverts it.
              setAiHasKey(true);
              if (!HAS_TAURI) return;
              void setAiProviderKey(key).catch(() => {
                setAiHasKey(false);
                setToast(t("settings.saveSettingError"));
              });
            }}
            onModel={(m) => {
              if (eff.ai_provider === "custom") {
                void saveCustomProviderModel(m)
                  .then(setCustomView)
                  .catch(() => setToast(t("settings.ai.customProviderSaveFailed")));
                return;
              }
              writeDraftPref("ai_provider_model", m, () => setAiProviderModel(m));
            }}
            onLoadModels={loadAiModels}
            onRevoke={revokeAiProvider}
            onCustomUrlSave={saveCustomUrl}
            onCustomKeySave={saveCustomKey}
            onCustomKeyRevoke={revokeCustomKey}
            onCustomConsentOpen={() => setCustomConsentOpen(true)}
            onToast={(message) => setToast(message)}
          />
        )}

        {panel === "diagnostics" && (
          <div style={PANEL_STACK}>
            {/* Same block, same allowlist and field order as the desktop panel, so
                a maintainer can diff a phone's paste against a computer's. */}
            <DiagnosticsBlock />
          </div>
        )}

        {/* The AI egress control (myne-md/myne#880). Below the provider rows
            rather than above them: it bounds what any of them may read, so it
            reads as the limit on the choices above rather than as a gate in
            front of them. This client already ENFORCED this list and reported
            its count; it could not author it. */}
        {panel === "ai" && (
          <div style={{ marginTop: 18 }}>
            <Group>
              <Row
                first
                onClick={() => setAiAdvancedOpen((open) => !open)}
                testId="settings.ai.advanced-row"
                expanded={aiAdvancedOpen}
              >
                <span style={rowLabel}>{t("settings.ai.groupAdvanced")}</span>
                <span
                  style={{
                    display: "flex",
                    transform: `rotate(${aiAdvancedOpen ? 90 : 0}deg)`,
                    transition: "transform var(--duration-fast) var(--ease-standard)",
                  }}
                >
                  <RowChevron />
                </span>
              </Row>
            </Group>
          </div>
        )}

        {panel === "ai" && aiAdvancedOpen && (
          <AiExcludedFoldersBlock folders={eff.ai_excluded_folders} onToast={setToast} />
        )}

        {/* AI limits (myne-md/myne#617 and meeting-ai, reached mobile in
            myne-md/myne#880): the device-local chat-history budget the shared
            core already enforced, and the shared meeting prompt for the device
            that actually captures meetings. */}
        {panel === "ai" && aiAdvancedOpen && (
          <AiLimitsBlock
            budget={eff.chat_history_budget}
            meetingPrompt={eff.meeting_ai_prompt}
            onToast={setToast}
          />
        )}

        {/* **Over the panel, not beside it.** The accepting action is rendered
            by this component and only by this component, so there is no route
            to a recorded consent that skips the disclosure. Dismissing stores
            nothing. */}
        {panel === "ai" && aiConsentFor !== null && (
          <AiConsentScreen
            provider={aiConsentFor}
            onCancel={() => setAiConsentFor(null)}
            onAccept={async () => {
              const wire = aiConsentFor;
              setAiConsentFor(null);
              // **The PROVIDER first, then the consent, and the order is not a
              // preference.** `set_ai_provider_with_dir` clears
              // `ai_provider_consent`, `ai_provider_key` and
              // `ai_provider_model` whenever the selection CHANGES, which on a
              // first-time approval it always has. Writing the consent first
              // therefore had it erased by the very next call, leaving a device
              // that looks configured, refuses every request as
              // `ConsentMissing`, and hides its own recovery row: the optimistic
              // draft keeps rendering the consent as granted until the sheet is
              // closed and reopened.
              //
              // The desktop twin already carries this order under a comment
              // naming the same failure. This copy had the opposite order and an
              // argument for it, which is the more expensive kind of wrong.
              // AWAITED, which is what makes the order above real. The
              // comment predates the await: `writeDraftPref` used to fire
              // and forget, so both commands raced to the prefs mutex and
              // the order written here decided nothing.
              await writeDraftPref("ai_provider", wire, () => setAiProvider(wire));
              writeDraftPref("ai_provider_consent", wire, () =>
                setAiProviderConsent(wire),
              );
            }}
          />
        )}

        {panel === "ai" && customConsentOpen && customView?.authority && (
          <AiConsentScreen
            provider="custom"
            recipientLabel={customView.authority}
            onCancel={() => setCustomConsentOpen(false)}
            onAccept={() => void acceptCustomConsent()}
          />
        )}

        {panel === "sync" && (
          <SyncHubPanel
            status={syncStatus}
            vaultId={vaultId}
            onSyncNow={syncNow}
            syncing={syncBusy}
            onOpenEndpoint={() => setPanel("sync-endpoint")}
            onOpenEnroll={() => setPanel("sync-enroll")}
            onOpenDevices={() => setPanel("sync-devices")}
            onOpenMembers={() => setPanel("sync-members")}
            onUnlockIdentity={onUnlockIdentity}
            onShowApprovalCode={
              onShowApprovalCode === undefined
                ? undefined
                : () => {
                    // The sheet closes FIRST: the wait is a stage, and leaving a
                    // sheet mounted over a stage change is how a phone ends up
                    // with a settings panel over a lock screen. `onClose` is the
                    // sheet's own exit, so the stage sees no stale panel.
                    onClose();
                    onShowApprovalCode();
                  }
            }
          />
        )}

        {panel === "sync-endpoint" && <SyncEndpointPanel />}

        {panel === "sync-enroll" && <SyncEnrollPanel onEnrolled={() => setPanel("sync")} />}

        {panel === "sync-devices" && <SyncDevicesPanel vaultId={vaultId} />}

        {panel === "sync-members" && <SyncMembersPanel />}

        {panel === "about" && (
          <div style={{ marginTop: 4 }}>
            <Group>
              <Row first>
                <span style={rowLabel}>{t("settings.about.sections.version")}</span>
                {/* `__APP_VERSION__`, not a literal. `mobile/vite.config.ts`
                    injects it from `mobile/package.json` and says in its own
                    comment that this row reads it — which was not true: the
                    literal here said `0.1.0` while the app shipped 0.5.0, so a
                    mobile About screen named a version four minors old and every
                    bug report from it pointed at a source tree that could not
                    contain the bug. myne-md/myne#555, `settings.panel.about`. */}
                <span style={{ fontSize: 16, color: "var(--fg-3)" }}>
                  {__APP_VERSION__} · {import.meta.env.MODE === "production" ? t("settings.about.updateChannelStable") : t("settings.about.dev")}
                </span>
              </Row>
              <Row>
                <span style={rowLabel}>{t("settings.about.licenseLabel")}</span>
                <span style={{ fontSize: 16, color: "var(--fg-3)" }}>AGPL-3.0</span>
              </Row>
            </Group>

            <CrashRecordRow
              onToast={(message) => setToast(message)}
              onOpenDiagnostics={() => setPanel("diagnostics")}
            />

            {/* The published legal documents (operations#15). They open on
                myne.md in the phone's browser rather than being embedded, so
                there is one text per document and no way for an app build to
                carry a stale one. `↗` rather than a chevron: a chevron here
                means "drills into another panel", and these leave the app.

                The Impressum is deliberately not listed — see the same
                omission and its reason in the desktop About panel. */}
            {/* The diagnostics block (myne-md/myne#1027). Same allowlist and same field order as
                the desktop panel, so a maintainer can diff a phone's paste against a computer's;
                the reader and the copy live in `components/DiagnosticsBlock.tsx`. It sits above
                the legal links because it is the thing a user in a bug thread is asked for. */}

            <SectionLabel>{t("settings.about.legalLabel")}</SectionLabel>
            <Group>
              {LEGAL_LINKS.map(({ doc, labelKey, testId }, i) => (
                <Row
                  key={doc}
                  first={i === 0}
                  onClick={() => {
                    void openUrl(legalUrl(doc, i18n.language));
                  }}
                  testId={testId}
                >
                  <span style={rowLabel}>{t(labelKey)}</span>
                  <span style={{ fontSize: 15, color: "var(--fg-3)", flex: "none" }} aria-hidden="true">
                    ↗
                  </span>
                </Row>
              ))}
            </Group>


          </div>
        )}

        {panel === "change-password" && (
          <div>
            {pwError && (
              <Banner kind="danger" style={{ marginBottom: 4 }}>
                {pwError}
              </Banner>
            )}
            <FieldLabel mt={pwError ? 10 : 4}>{t("settings.changePassword.currentLabel")}</FieldLabel>
            <SheetInput type="password" value={currentPw} onChange={setCurrentPw} autoFocus placeholder={t("settings.changePassword.currentLabel")} />
            <FieldLabel mt={16}>{t("settings.changePassword.newLabel")}</FieldLabel>
            <SheetInput type="password" value={newPw} onChange={setNewPw} placeholder={t("settings.vault.newPasswordPlaceholder")} />
            {newPw.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <StrengthMeter level={strengthLevel(newPw)} />
              </div>
            )}
            <FieldLabel mt={16}>{t("settings.changePassword.confirmLabel")}</FieldLabel>
            <SheetInput type="password" value={confirmPw} onChange={setConfirmPw} placeholder={t("settings.vault.reenterNewPassword")} />
            <div style={{ marginTop: 14, fontSize: 13, lineHeight: 1.5, color: "var(--fg-3)" }}>
              {t("settings.vault.changePasswordFootnote")}
            </div>
            <div style={{ marginTop: 18 }}>
              <Button onClick={submitChangePassword} disabled={pwBusy}>
                {pwBusy ? t("settings.vault.changing") : t("common.changepassword")}
              </Button>
            </div>
          </div>
        )}

        {panel === "delete-vault" && (
          <div>
            {/* What this action means, and it is not a styling switch (audit K2-i).
                On a SHARED (member) vault this same command removes this device's
                copy and nothing else: the vault and its notes stay on the server
                and the owner's other devices, the member's account is untouched,
                and the vault can be added again from the member's own recovery
                phrase. The owner's warning ("This permanently deletes this vault
                and all of its notes from this device. This cannot be undone.") is
                false twice in the dangerous direction, so the member arm renders
                the member heading's eyebrow and the shared disclosure VERBATIM
                instead — the owner's sentence is absent, not corrected after it. */}
            {member ? (
              <>
                <div data-testid="settings.member-remove-eyebrow" style={MEMBER_REMOVE_EYEBROW_STYLE}>
                  {t("settings.deleteVault.memberEyebrow")}
                </div>
                <p data-testid="settings.member-removal-disclosure" style={MEMBER_REMOVE_DISCLOSURE_STYLE}>
                  {MEMBER_VAULT_REMOVAL_DISCLOSURE}
                </p>
              </>
            ) : (
              <Banner kind="danger" style={{ marginBottom: 14 }}>
                {t("settings.deleteVault.warning")}
              </Banner>
            )}
            {/* myne-md/myne#761: the same sentence the desktop form carries. iOS
                destroys the per-vault keychain item and Android keeps no such key,
                which is the sentence's own second clause; it is rendered on both so
                the two Tauri clients do not disagree about the same constant.
                Behind an info control since myne-md/myne#960, with the sentence
                unchanged. */}
            <div style={DELETE_KEYCHAIN_NOTE_ROW_STYLE}>
              <InfoNote
                testId="settings.delete-vault.keychain-note"
                paragraphs={[t("settings.deleteVault.keychainNote")]}
              />
            </div>
            {deleteError && (
              <Banner kind="danger" style={{ marginBottom: 14 }}>
                {deleteError}
              </Banner>
            )}
            <FieldLabel mt={0}>{t("settings.deleteVault.typeToConfirmLabel")}</FieldLabel>
            <SheetInput value={confirmText} onChange={setConfirmText} placeholder="DELETE" mono />
            <div style={{ marginTop: 18 }}>
              <button
                onClick={submitDelete}
                disabled={!canDelete || deleteBusy}
                style={{
                  width: "100%",
                  height: 50,
                  border: "none",
                  borderRadius: 8,
                  background: canDelete ? "var(--danger)" : "color-mix(in srgb, var(--danger) 35%, var(--bg-2))",
                  color: "#fff",
                  fontFamily: "var(--font-sans)",
                  fontSize: 16,
                  fontWeight: 600,
                  cursor: canDelete && !deleteBusy ? "pointer" : "not-allowed",
                  opacity: canDelete ? 1 : 0.7,
                }}
              >
                {deleteBusy
                  ? member
                    ? t("settings.deleteVault.memberSubmitInFlight")
                    : t("attachments.deleteDialog.deleting")
                  : member
                    ? t("settings.deleteVault.memberSubmit")
                    : t("settings.deleteVault.deleteButton")}
              </button>
            </div>
          </div>
        )}
      </div>

      {toast && (
        <div style={{ position: "absolute", insetInlineStart: 0, insetInlineEnd: 0, bottom: 92, display: "flex", justifyContent: "center", pointerEvents: "none" }}>
          <Toast icon="check">{toast}</Toast>
        </div>
      )}
        </>
      )}
    </Sheet>
  );
}
