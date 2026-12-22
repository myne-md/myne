// Cross-person NTV8 shared vault: real-transport presence, poke and live typing.
//
// # What no other scenario proves
//
// `collab-presence.e2e.ts` injects a frame with `emitEventToSelf` (no
// transport), `setupTwoSyncedDevices` defaults to the legacy v0.1 account shape,
// and `member-devices.e2e.ts` recovers the same member phrase on two devices
// (one person namespace). The bug this scenario catches was specific to a
// PERSON-BORN (`NTV8`) vault shared between TWO DIFFERENT PEOPLE: the owner's
// stream used a membership token in the vault namespace while the member's
// stream used the person token in the member's personal namespace, so the two
// devices exchanged zero awareness frames and poke parked on 401. The server
// fix scopes both streams to the vault namespace (myne-server branch
// `5-vault-scoped-streams`), so this spec runs only against a server built with
// that fix when the defect is being exercised.
//
// # Setup
//
// Owner (person 1) creates the identity and a person-born NTV8 vault on the
// first run, registers the identity, waits for the cycle to publish, and reads
// the owner identity code. Member (person 2) recovers a different phrase, is
// invited and accepts into the same shared vault. The setup asserts both
// `vault.meta` frames start with NTV8 and are byte-identical (same SHA-256),
// and that the two `person_id_hex` values differ. Then both open the same note.
//
// # Assertions
//
// - `sync_awareness_stats` on BOTH devices: `received > 0`, `presenceRouted > 0`,
//   `framesPosted > 0`, `rxNoRoom == 0`, `rxOpenFailed == 0`.
// - `editor.remote-cursor` on both sides after a presence/cursor change.
// - Who-is-here right-sidebar tab shows at least one non-empty
//   `editor.presence-row` on both sides (the other person; the name may resolve
//   or render the unknown fallback).
// - Poke/no-poll: a durable edit on A reaches B's open note within 2 s with NO
//   `sync_now` call on B.
// - Typing without stopping: a short keystroke sequence on A reaches B's editor
//   buffer within a generous 5 s bound with NO `sync_now` on B; the measured
//   latency is printed for the manual record.
//
// Vault-count precondition: one person-born vault on the owner, zero on the
// member before the accept. SYNC-13: phrases/passwords are in-source scenario
// constants and never printed; failure messages carry counters only.
// Self-skips without the tauri-driver harness AND the `myne-server` binary.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { harnessSupported, type AppSession } from "./support/session";
import { startSyncServer, syncServerSupported } from "./support/sync-server";
import {
  activeNoteId,
  clickNoteRow,
  createNote,
  editorText,
  ipcOk,
  pageSeatInvoke,
  waitForSaved,
} from "./support/flows";
import { describeE2E } from "./support/scenario";
import { testIdSelector } from "./support/webdriver";
import {
  MEMBER_NAME,
  SYNC_BUDGET_MS,
  acceptInvite,
  createMemberIdentity,
  launchMemberDevice,
  launchPersonOwnerDevice,
  sendInvite,
  sleep,
  syncNow,
  type Session,
} from "./support/member-fleet";

const driver = harnessSupported();
const server = syncServerSupported();
const ready = driver.ok && server.ok;

if (!ready) {
  // eslint-disable-next-line no-console
  console.warn(
    `[e2e] collab-person-share skipped: ${!driver.ok ? driver.reason : server.reason}`,
  );
}

const describeCanary = ready ? describeE2E : describe.skip;

/** Scenario note body markers (needle-design rule: ≥24 lowercase alnum). */
const NOTE_TITLE = "Shared Person Note";
const BASE_MARKER = "personbase7k2m9qx4w8e5rj0ttzz";
const POKE_MARKER = "personpokebody9j4dc6nb0ply5fg1uu";
const LIVE_TYPE_MARKER = "persontyping2s8we4rt7yu0iop3mm";

/** `sync_awareness_stats` shape (`core/src/plugins/sync/awareness_listener.rs`). */
interface AwarenessStats {
  batchesPosted: number;
  framesPosted: number;
  lastBatchLen: number;
  generation: number;
  rooms: number;
  received: number;
  presenceRouted: number;
  rxNoRoom: number;
  rxSelfEcho: number;
  rxNoSession: number;
  rxNoOpenNote: number;
  rxOpenFailed: number;
  windowMs: number;
}

interface PersonStatus {
  state: string | null;
  identity_unlocked: boolean;
  person_id_hex: string | null;
}

const CM_CONTENT = testIdSelector("editor.content") + " .cm-content";

/** The single vault directory's `vault.meta` bytes for a device. */
function readVaultMeta(appDataDir: string): Buffer {
  const vaultsDir = join(appDataDir, "vaults");
  const ids = readdirSync(vaultsDir, { withFileTypes: true })
    .filter((d: { isDirectory(): boolean }) => d.isDirectory())
    .map((d: { name: string }) => d.name);
  expect(ids).toHaveLength(1);
  return readFileSync(join(vaultsDir, ids[0], "vault.meta"));
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readStats(session: Session): Promise<AwarenessStats> {
  return (await ipcOk(session, "plugin:sync|sync_awareness_stats", {})) as AwarenessStats;
}

async function readPersonStatus(session: Session): Promise<PersonStatus> {
  return (await ipcOk(session, "plugin:sync|sync_person_status", {})) as PersonStatus;
}

async function readNote(session: Session, noteId: string): Promise<string> {
  return (await ipcOk(session, "plugin:notes|note_read", { noteId })) as string;
}

/** Wait for the sidebar row of `noteId`, then open it and wait for the active tab. */
async function openNoteOn(session: Session, noteId: string): Promise<void> {
  const deadline = Date.now() + SYNC_BUDGET_MS;
  for (;;) {
    let found = false;
    for (const row of await session.byTestIdAll("notes.row")) {
      if ((await row.attribute("data-note-id")) === noteId) {
        found = true;
        break;
      }
    }
    if (found) break;
    if (Date.now() >= deadline) {
      throw new Error(`the sidebar never offered a row for note ${noteId}`);
    }
    await syncNow(session).catch(() => {});
    await sleep(1_000);
  }
  await clickNoteRow(session, noteId);
  await session.waitUntil(
    async () => ((await activeNoteId(session)) === noteId ? true : null),
    { label: `the note ${noteId} is the active tab`, timeoutMs: 20_000 },
  );
}

async function publishPresence(session: Session, noteId: string, cursor: number): Promise<void> {
  await pageSeatInvoke(
    session,
    "plugin:live|live_session_set_presence",
    { noteId, cursor, selection: null, label: null },
    10_000,
  );
}

/** Open the right panel's "who is here" tab. */
async function openWhoIsHere(session: Session): Promise<void> {
  await session.byTestId("editor.right-panel-tabs", { timeoutMs: 20_000 });
  await (
    await session.waitForElement(
      testIdSelector("editor.right-panel-tab", { "data-panel-tab-id": "who-is-here" }),
    )
  ).click();
  await session.waitUntil(
    async () => {
      for (const tab of await session.byTestIdAll("editor.right-panel-tab")) {
        if (
          (await tab.attribute("data-panel-tab-id")) === "who-is-here" &&
          (await tab.attribute("data-active")) === "true"
        ) {
          return true;
        }
      }
      return null;
    },
    { label: "the who-is-here tab is the active right-panel tab", timeoutMs: 15_000 },
  );
}

async function waitForPresenceRow(session: Session, label: string): Promise<string> {
  return session.waitUntil(
    async () => {
      for (const row of await session.byTestIdAll("editor.presence-row")) {
        const text = ((await row.textContent()) ?? "").trim();
        if (text.length > 0) return text;
      }
      return null;
    },
    { label, timeoutMs: 30_000 },
  );
}

/** Focus the live CodeMirror content for the keystroke path and return its handle. */
async function focusEditorForTyping(session: Session) {
  return session.waitUntil(
    async () => {
      const lines = await session.findElements(`${CM_CONTENT} .cm-line`);
      const target = lines.at(-1) ?? (await session.findElements(CM_CONTENT))[0];
      if (!target) return null;
      try {
        await target.clickOnce();
      } catch {
        return null;
      }
      return (await session.findElements(CM_CONTENT))[0] ?? null;
    },
    { label: "editor focused for live typing", timeoutMs: 10_000 },
  );
}

/**
 * Publish presence from both devices until both report a delivered peer frame
 * AND render the other's remote cursor, republishing with a bumped cursor each
 * round so the sealer never coalesces the frame away.
 */
async function waitForMutualLivePresence(
  a: AppSession,
  b: AppSession,
  noteId: string,
): Promise<{ statsA: AwarenessStats; statsB: AwarenessStats }> {
  // Both notes must be open and their rooms subscribed before the first frames
  // are published, so a pre-subscription frame cannot be dropped and counted.
  for (const [label, device] of [
    ["owner", a],
    ["member", b],
  ] as const) {
    await device.session.waitUntil(
      async () => {
        const stats = await readStats(device.session);
        return stats.rooms >= 1 && stats.generation >= 1 ? stats : null;
      },
      { label: `${label}'s awareness stream and room are connected`, timeoutMs: 30_000 },
    );
  }

  let cursorA = 1;
  let cursorB = 100;
  const deadline = Date.now() + 60_000;
  let last = "";
  for (;;) {
    await publishPresence(a.session, noteId, cursorA);
    await publishPresence(b.session, noteId, cursorB);
    cursorA += 2;
    cursorB += 2;
    await sleep(1_000);

    const statsA = await readStats(a.session);
    const statsB = await readStats(b.session);
    const cursorsA = await a.session.byTestIdAll("editor.remote-cursor");
    const cursorsB = await b.session.byTestIdAll("editor.remote-cursor");
    const healthy = (s: AwarenessStats): boolean =>
      s.received > 0 &&
      s.presenceRouted > 0 &&
      s.framesPosted > 0 &&
      s.rxNoRoom === 0 &&
      s.rxOpenFailed === 0;
    if (healthy(statsA) && healthy(statsB) && cursorsA.length > 0 && cursorsB.length > 0) {
      return { statsA, statsB };
    }
    last = JSON.stringify({
      statsA,
      statsB,
      remoteCursorsA: cursorsA.length,
      remoteCursorsB: cursorsB.length,
    });
    if (Date.now() >= deadline) {
      throw new Error(`live presence did not reach both devices within 60000 ms: ${last}`);
    }
  }
}

describeCanary("CP-1 cross-person NTV8 shared vault live collaboration (#49)", () => {
  // Vault-count precondition: 1 person-born NTV8 vault on the owner; the member
  // joins it via invite/accept. Explicit budget: two Argon2id-heavy creations, a
  // publish wait, invite/accept, sync convergence and live typing.
  it(
    "exchanges awareness, cursor, poke and live typing between two different people over the real transport",
    { timeout: 600_000 },
    async () => {
      const srv = await startSyncServer();
      let owner: AppSession | undefined;
      let member: AppSession | undefined;
      try {
        const launchedOwner = await launchPersonOwnerDevice(srv.url);
        owner = launchedOwner.owner;
        member = await launchMemberDevice(1, srv.url);
        const ownerDevice: AppSession = owner;
        const memberDevice: AppSession = member;

        const memberCode = await createMemberIdentity(memberDevice);

        // Two DIFFERENT people, asserted from the real identity status (public
        // person ids only; no phrase or credential is printed).
        const ownerStatus = await readPersonStatus(ownerDevice.session);
        const memberStatus = await readPersonStatus(memberDevice.session);
        expect(ownerStatus.person_id_hex, "owner has a person id").toBeTruthy();
        expect(memberStatus.person_id_hex, "member has a person id").toBeTruthy();
        expect(memberStatus.person_id_hex).not.toBe(ownerStatus.person_id_hex);

        await sendInvite(ownerDevice, memberCode);
        await acceptInvite(memberDevice, launchedOwner.ownerCode, MEMBER_NAME);

        // Both devices must hold the same person-born NTV8 vault frame. The
        // invite pushes the updated meta before posting the invite, so the
        // member's accept fetches the same bytes; nudge sync if a catch-up lag
        // leaves them apart briefly.
        let ownerMeta = readVaultMeta(ownerDevice.appDataDir);
        let memberMeta = readVaultMeta(memberDevice.appDataDir);
        for (let i = 0; i < 30 && sha256(ownerMeta) !== sha256(memberMeta); i++) {
          await syncNow(ownerDevice.session).catch(() => {});
          await syncNow(memberDevice.session).catch(() => {});
          await sleep(1_000);
          ownerMeta = readVaultMeta(ownerDevice.appDataDir);
          memberMeta = readVaultMeta(memberDevice.appDataDir);
        }
        expect(ownerMeta.subarray(0, 4).toString("latin1")).toBe("NTV8");
        expect(memberMeta.subarray(0, 4).toString("latin1")).toBe("NTV8");
        expect(sha256(memberMeta), "both devices hold the same vault frame").toBe(
          sha256(ownerMeta),
        );

        try {
          // ---- the shared note, open on both devices ----
          await createNote(ownerDevice.session, NOTE_TITLE);
          const noteId = await activeNoteId(ownerDevice.session);
          expect(noteId, "the owner has the new note open").not.toBeNull();
          const id = noteId as string;
          await (await ownerDevice.session.byTestId("editor.content", { timeoutMs: 20_000 }));
          await pageSeatInvoke(ownerDevice.session, "plugin:live|live_session_set_presence", {
            noteId: id,
            cursor: 1,
            selection: null,
            label: null,
          }, 10_000);
          // The base body is typed through the editor and saved, then pushed, so
          // the member opens a note with body content (cursor offsets need it).
          const contentOwner = await focusEditorForTyping(ownerDevice.session);
          await contentOwner.sendKeys(BASE_MARKER);
          await waitForSaved(ownerDevice.session);
          await syncNow(ownerDevice.session);

          await openNoteOn(memberDevice.session, id);
          await memberDevice.session.waitUntil(
            async () => ((await editorText(memberDevice.session)).includes(BASE_MARKER) ? true : null),
            { label: "the member's open editor shows the replicated note body", timeoutMs: 30_000 },
          );
          await pageSeatInvoke(memberDevice.session, "plugin:live|live_session_open", { noteId: id }, 15_000);

          // ---- awareness transport, remote cursor and roster on BOTH sides ----
          const { statsA, statsB } = await waitForMutualLivePresence(ownerDevice, memberDevice, id);
          for (const [label, stats] of [
            ["owner", statsA],
            ["member", statsB],
          ] as const) {
            expect(stats.received, `${label} received awareness frames`).toBeGreaterThan(0);
            expect(stats.presenceRouted, `${label} routed peer presence`).toBeGreaterThan(0);
            expect(stats.framesPosted, `${label} posted awareness frames`).toBeGreaterThan(0);
            expect(stats.rxNoRoom, `${label} rxNoRoom`).toBe(0);
            expect(stats.rxOpenFailed, `${label} rxOpenFailed`).toBe(0);
          }
          expect(
            (await ownerDevice.session.byTestIdAll("editor.remote-cursor")).length,
            "the owner renders the member's remote cursor",
          ).toBeGreaterThan(0);
          expect(
            (await memberDevice.session.byTestIdAll("editor.remote-cursor")).length,
            "the member renders the owner's remote cursor",
          ).toBeGreaterThan(0);

          await openWhoIsHere(ownerDevice.session);
          await openWhoIsHere(memberDevice.session);
          const ownerRow = await waitForPresenceRow(
            ownerDevice.session,
            "the owner's who-is-here tab shows the member",
          );
          const memberRow = await waitForPresenceRow(
            memberDevice.session,
            "the member's who-is-here tab shows the owner",
          );
          expect(ownerRow.length).toBeGreaterThan(0);
          expect(memberRow.length).toBeGreaterThan(0);
          expect(await ownerDevice.session.byTestIdAll("editor.presence-empty")).toHaveLength(0);
          expect(await memberDevice.session.byTestIdAll("editor.presence-empty")).toHaveLength(0);

          // ---- poke/no-poll: a durable edit on A reaches B without sync_now(B) ----
          const contentForPoke = await focusEditorForTyping(ownerDevice.session);
          await contentForPoke.sendKeys(POKE_MARKER);
          await waitForSaved(ownerDevice.session);
          const pokeStartedAt = Date.now();
          await syncNow(ownerDevice.session);
          // Assert the DURABLE note content on B (note_read reads disk), not only
          // the live editor buffer: the live frame can arrive on its own, whereas
          // a durable marker on disk requires the poke to have woken B's sync loop
          // and pulled the pushed blob with no sync_now call on B.
          await memberDevice.session.waitUntil(
            async () =>
              ((await readNote(memberDevice.session, id)).includes(POKE_MARKER) ? true : null),
            {
              label: "the member's durable note content shows the owner's edit within 2 s (no sync_now)",
              timeoutMs: 2_000,
            },
          );
          const pokeMs = Date.now() - pokeStartedAt;
          expect(pokeMs, "poke propagation stays within the 2 s bound").toBeLessThanOrEqual(2_000);
          await memberDevice.session.waitUntil(
            async () =>
              ((await editorText(memberDevice.session)).includes(POKE_MARKER) ? true : null),
            { label: "the member's open editor shows the poked edit", timeoutMs: 5_000 },
          );
          // eslint-disable-next-line no-console
          console.info(`[e2e] collab-person-share poke propagation latency: ${pokeMs} ms`);

          // ---- typing without stopping: the keystroke path reaches B's buffer ----
          const contentForLive = await focusEditorForTyping(ownerDevice.session);
          const liveStartedAt = Date.now();
          await contentForLive.sendKeys(LIVE_TYPE_MARKER);
          await memberDevice.session.waitUntil(
            async () =>
              (await editorText(memberDevice.session)).includes(LIVE_TYPE_MARKER) ? true : null,
            {
              label: "the member's editor shows the owner's live keystrokes within 5 s (no sync_now)",
              timeoutMs: 5_000,
            },
          );
          const liveTypingMs = Date.now() - liveStartedAt;
          expect(liveTypingMs, "live typing stays within the generous 5 s bound").toBeLessThan(5_000);
          await ownerDevice.session.waitUntil(
            async () => ((await editorText(ownerDevice.session)).includes(LIVE_TYPE_MARKER) ? true : null),
            { label: "the owner's editor shows the typed marker", timeoutMs: 5_000 },
          );
          // eslint-disable-next-line no-console
          console.info(`[e2e] collab-person-share live typing latency: ${liveTypingMs} ms`);

          // A live edit in front of the user must not raise the durable merge
          // toast on the peer (`sync://live-remote-merged` is the pane signal).
          await sleep(500);
          expect(
            await memberDevice.session.byTestIdAll("sync.remote-merge-hint"),
            "a live edit raises no durable merge hint on the peer",
          ).toHaveLength(0);

          // The awareness leg stays sane after the content traffic.
          const finalStats = await readStats(memberDevice.session);
          expect(finalStats.rxNoRoom, "member rxNoRoom stays zero").toBe(0);
          expect(finalStats.rxOpenFailed, "member rxOpenFailed stays zero").toBe(0);
        } catch (e) {
          for (const [role, session] of [
            ["owner", ownerDevice],
            ["member", memberDevice],
          ] as const) {
            try {
              await session.saveArtifacts(`cps-${role}`);
            } catch (artifactError) {
              // eslint-disable-next-line no-console
              console.warn(`[e2e] ${role} artifact save failed: ${(artifactError as Error).message}`);
            }
          }
          throw e;
        }
      } finally {
        if (member) await member.teardown();
        if (owner) await owner.teardown();
        await srv.teardown();
      }
    },
  );
});
