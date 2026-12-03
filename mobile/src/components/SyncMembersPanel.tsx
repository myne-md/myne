// Mobile Sync settings: the read-only members panel.
//
// Split out of `SyncSettingsPanels.tsx` (audit 8.1 #22), which stays the import
// surface for the whole family and documents the honesty discipline they share.

import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useMembers } from "../lib/sync";
import { SectionLabel } from "@myne/field-label";
import { Group, Row, rowLabel } from "./syncPanelChrome";

/**
 * Members & Security (B2B, myne-md/myne#712 task 9). READ-ONLY on mobile: it
 * lists the shared vault's members with their authority and the current
 * group-key epoch, and states the removal limits honestly. The invite and
 * removal flows need the person-identity phrase prompt, which stays desktop-first
 * until the member wire lands, so this panel never renders an owner-only control
 * a phone cannot use. Copy comes from the shared `sync.memberRoster.*` catalog keys
 * through `useTranslation`. The "plain English, no i18n" note this comment used to
 * carry was already false when it was written. Styling goes through the shared
 * primitives + tokens, never inline literals.
 *
 * Each row's identity follows the desktop list's ONE RULE (myne-md/myne#851 task 15,
 * `src/components/sync/MemberRosterPanel.tsx`): the VERIFIED name where the signed
 * store holds one — the caller's OWN row included, with a "You" marker beside it so
 * the owner sees the same name the other members do — the short fingerprint
 * otherwise, and a marker when a record exists that no signature backs. An unnamed
 * self row keeps the badge in the name slot, there being no name to show.
 * Read-only here means no rename affordance, not a second rule: a member reads the
 * same three answers on a phone as on a computer, so "who is this" cannot depend on
 * which client happens to be open.
 */
export function SyncMembersPanel() {
  const { t } = useTranslation();
  const { members, authority, groupKeyEpoch, error } = useMembers();

  return (
    <div style={MEMBERS_WRAP}>
      <SectionLabel mt={0}>{t("sync.members.title")}</SectionLabel>
      <Group>
        {/* Omitted, not guessed, while the role is unknown (myne-md/myne#938 task
            13). `authority` is `null` until the roster has been read and stays
            `null` when the read failed, so the absent-not-disabled rule applies to
            a FACT rather than to a control: a phone that has not learned whether
            this vault is shared shows no access row at all, and the error row
            below says why. Rendering "Member" here was the phone asserting a role
            it had never been told, to the one person it would most mislead. */}
        {authority !== null ? (
          <Row first testId="sync.members.authority">
            <span style={rowLabel}>{t("sync.members.access")}</span>
            <span style={MEMBERS_VALUE}>
              {authority === "owner"
                ? t("sync.memberRoster.ownerBadge")
                : t("sync.memberRoster.memberBadge")}
            </span>
          </Row>
        ) : null}
        {groupKeyEpoch !== null ? (
          <Row testId="sync.members.epoch">
            <span style={rowLabel}>{t("sync.members.epochLabel")}</span>
            <span style={MEMBERS_VALUE}>{groupKeyEpoch}</span>
          </Row>
        ) : null}
      </Group>

      <SectionLabel>{t("sync.members.people")}</SectionLabel>
      <Group>
        {error ? (
          <Row first testId="sync.members.error">
            <span style={MEMBERS_ERROR}>{t("sync.memberRoster.error")}</span>
          </Row>
        ) : members.length === 0 ? (
          <Row first testId="sync.members.empty">
            <span style={MEMBERS_MUTED}>{t("sync.memberRoster.empty")}</span>
          </Row>
        ) : (
          members.map((m, i) => (
            <Row key={m.fingerprint_hex} first={i === 0} testId="sync.members.row">
              <div style={MEMBERS_STACK}>
                {/* The one rule, in the desktop list's arm ORDER: the caller's OWN
                    row first, which now renders its VERIFIED name like every other
                    row and adds a "You" marker beside it, so its owner sees what the
                    other members see. An unnamed self row keeps the badge in the name
                    slot — there is no name to show. Then a VERIFIED name, then the
                    fingerprint. `unverified` is a real third answer rather than a
                    missing one: a record exists and nothing backs it, which is what
                    the marker says, and the name it
                    claimed is never rendered. */}
                {m.is_self ? (
                  <>
                    <span data-testid="sync.members.name" style={MEMBERS_VALUE}>
                      {m.name_state === "verified"
                        ? m.display_name
                        : t("sync.memberRoster.youBadge")}
                    </span>
                    {m.name_state === "verified" ? (
                      <span data-testid="sync.members.you" style={MEMBERS_MUTED}>
                        {t("sync.memberRoster.youBadge")}
                      </span>
                    ) : null}
                  </>
                ) : m.name_state === "verified" ? (
                  <span data-testid="sync.members.name" style={MEMBERS_VALUE}>
                    {m.display_name}
                  </span>
                ) : (
                  <>
                    <span data-testid="sync.members.fingerprint" style={MEMBERS_FINGERPRINT}>
                      {m.fingerprint_hex.slice(0, 16)}
                    </span>
                    {m.name_state === "unverified" ? (
                      <span data-testid="sync.members.name-unverified" style={MEMBERS_WARNING}>
                        {t("sync.memberRoster.nameUnverified")}
                      </span>
                    ) : null}
                  </>
                )}
              </div>
              <div style={MEMBERS_STACK}>
                <span style={MEMBERS_MUTED}>
                  {m.role === "owner"
                    ? t("sync.memberRoster.ownerBadge")
                    : t("sync.memberRoster.memberBadge")}
                </span>
                {m.continuity === "changed" ? (
                  <span style={MEMBERS_ERROR}>{t("sync.memberRoster.keyChanged")}</span>
                ) : null}
                {m.continuity === "owner-confirmed" ? (
                  <span style={MEMBERS_MUTED}>{t("sync.memberRoster.relinkConfirmed")}</span>
                ) : null}
                {(m.continuity === "current" || m.continuity === null) &&
                m.previous_fingerprint_hex ? (
                  <span style={MEMBERS_MUTED}>{t("sync.memberRoster.rotated")}</span>
                ) : null}
              </div>
            </Row>
          ))
        )}
      </Group>

      <SectionLabel>{t("sync.members.removalLimitsLabel")}</SectionLabel>
      <p style={MEMBERS_NOTICE}>{t("sync.memberRoster.removalLimits")}</p>
    </div>
  );
}

const MEMBERS_WRAP: CSSProperties = {
  padding: "0 var(--space-4) var(--space-6)",
};

const MEMBERS_STACK: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "var(--space-1)",
  minWidth: 0,
};

const MEMBERS_VALUE: CSSProperties = {
  color: "var(--fg-1)",
  fontSize: "var(--text-sm)",
};

const MEMBERS_MUTED: CSSProperties = {
  color: "var(--fg-2)",
  fontSize: "var(--text-sm)",
};

const MEMBERS_ERROR: CSSProperties = {
  color: "var(--danger)",
  fontSize: "var(--text-sm)",
};

// The unverified-name marker (`myne-md/myne#851` task 5). `--warning` rather than
// `--danger`: a name record whose signature does not check out is a fact to state
// plainly, not an alarm about a vault that is broken here and now. The desktop twin
// (`src/components/sync/MemberRosterPanel.tsx`'s `WARNING_STYLE`) states the same rule,
// so the two lists cannot drift again.
const MEMBERS_WARNING: CSSProperties = {
  color: "var(--warning)",
  fontSize: "var(--text-sm)",
};

const MEMBERS_FINGERPRINT: CSSProperties = {
  color: "var(--fg-3)",
  fontSize: "var(--text-xs)",
  fontFamily: "var(--font-mono)",
};

const MEMBERS_NOTICE: CSSProperties = {
  color: "var(--fg-2)",
  fontSize: "var(--text-sm)",
  lineHeight: 1.5,
  marginTop: "var(--space-2)",
};
