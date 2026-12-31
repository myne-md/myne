// The host awareness store (`collab-presence-ui` task 3).
//
// Peers are keyed by NOTE (`peersByNote`), so two panes on two notes never fight
// over one binding. These tests read each note's peers through
// `awarenessNotePeers`.

import { describe, expect, it } from "vitest";
import {
  AWARENESS_GRACE_MS,
  awarenessClear,
  awarenessDropPeer,
  awarenessNotePeers,
  awarenessOnDrop,
  awarenessPrune,
  awarenessResolveLabel,
  awarenessSweep,
  awarenessUpsert,
  EMPTY_AWARENESS,
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_TTL_MS,
  type PresenceUpdate,
} from "../../../src/notes/collab/awarenessStore";

function update(over: Partial<PresenceUpdate>): PresenceUpdate {
  return {
    noteId: "note-1",
    actorId: "actor-a",
    // What production sends: `reportLivePresence` passes a null label
    // (`src/notes/liveNote.ts`). The labelled case is exercised explicitly below.
    label: null,
    cursor: 3,
    selection: null,
    frameType: "presence",
    ...over,
  };
}

describe("awareness store", () => {
  it("keeps each note's peers separate (A never reaches B)", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({}));
    expect(awarenessNotePeers(s, "note-1").size).toBe(1);
    // A second note starts empty and does not disturb the first.
    expect(awarenessNotePeers(s, "note-2").size).toBe(0);
    s = awarenessUpsert(s, update({ noteId: "note-2", actorId: "z" }));
    expect(awarenessNotePeers(s, "note-1").size).toBe(1);
    expect(awarenessNotePeers(s, "note-2").size).toBe(1);
  });

  it("upserts per actor within a note", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a", cursor: 1 }));
    s = awarenessUpsert(s, update({ actorId: "b", label: "Bob", cursor: 2 }));
    expect(awarenessNotePeers(s, "note-1").size).toBe(2);
    s = awarenessUpsert(s, update({ actorId: "a", cursor: 9 }));
    expect(awarenessNotePeers(s, "note-1").get("a")?.caret).toBe(9);
    expect(awarenessNotePeers(s, "note-1").size).toBe(2);
  });

  it("marks a label-less frame un-attributed", () => {
    const s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a", label: null }));
    expect(awarenessNotePeers(s, "note-1").get("a")?.unAttributed).toBe(true);
    expect(awarenessNotePeers(s, "note-1").get("a")?.label).toBeNull();
  });

  it("DISCARDS a frame-supplied label, so the resolver is the only writer", () => {
    // The frame carries a name the peer asserts about itself, and the store must not
    // use it (`member-devices` task 5). Trusting it names one device two ways, since
    // the version history runs the resolver and never sees a frame, and it flips
    // `unAttributed` off, which is the flag that makes `resolvePeerLabels` skip the
    // peer. So a labelled frame lands exactly like an unlabelled one: un-attributed,
    // and the roster shows the degraded copy until the resolver answers.
    const s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a", label: "Ada" }));
    expect(awarenessNotePeers(s, "note-1").get("a")?.label).toBeNull();
    expect(awarenessNotePeers(s, "note-1").get("a")?.unAttributed).toBe(true);
  });

  it("keeps a resolved label when a later frame for the same actor arrives", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a", cursor: 1 }));
    s = awarenessResolveLabel(s, "a", { kind: "text", text: "furkan" });
    s = awarenessUpsert(s, update({ actorId: "a", cursor: 7, label: "Mallory" }));
    const peer = awarenessNotePeers(s, "note-1").get("a");
    expect(peer?.label).toEqual({ kind: "text", text: "furkan" });
    expect(peer?.unAttributed).toBe(false);
    expect(peer?.caret).toBe(7);
  });

  it("normalizes a positional-array selection and rejects a malformed one", () => {
    // The wire used to send a Rust tuple, i.e. a JSON array. Left as-is it reached the
    // decoration builder, whose `.anchor` on an array is `undefined`, so `Math.min`
    // produced NaN and the whole dispatch threw.
    const arrayish = awarenessUpsert(EMPTY_AWARENESS, {
      ...update({ actorId: "a" }),
      selection: [2, 5] as unknown as { anchor: number; head: number },
    });
    expect(awarenessNotePeers(arrayish, "note-1").get("a")?.selection).toEqual({
      anchor: 2,
      head: 5,
    });
    const objectish = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "b" }));
    expect(awarenessNotePeers(objectish, "note-1").get("b")?.selection).toBeNull();
    const malformed = awarenessUpsert(EMPTY_AWARENESS, {
      ...update({ actorId: "c" }),
      selection: { anchor: 1 } as unknown as { anchor: number; head: number },
    });
    expect(awarenessNotePeers(malformed, "note-1").get("c")?.selection).toBeNull();
  });

  it("drops one peer on leave, from every note", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a" }));
    s = awarenessUpsert(s, update({ actorId: "b" }));
    s = awarenessUpsert(s, update({ noteId: "note-2", actorId: "a" }));
    s = awarenessDropPeer(s, "a");
    expect([...awarenessNotePeers(s, "note-1").keys()]).toEqual(["b"]);
    expect(awarenessNotePeers(s, "note-2").size).toBe(0);
  });

  it("holds peers through the grace window on a drop, then clears", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({}));
    s = awarenessOnDrop(s, 1000);
    // Before the window: held.
    s = awarenessSweep(s, 1000 + AWARENESS_GRACE_MS - 1);
    expect(awarenessNotePeers(s, "note-1").size).toBe(1);
    // At/after the window: cleared.
    s = awarenessSweep(s, 1000 + AWARENESS_GRACE_MS);
    expect(awarenessNotePeers(s, "note-1").size).toBe(0);
    expect(s.droppedAt).toBeNull();
  });

  it("a frame arriving after a drop cancels it (reconnect does not flicker)", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({}));
    s = awarenessOnDrop(s, 1000);
    s = awarenessUpsert(s, update({ cursor: 5 }));
    expect(s.droppedAt).toBeNull();
    expect(awarenessNotePeers(s, "note-1").size).toBe(1);
  });

  it("clears immediately on lock / vault leave", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({}));
    s = awarenessClear();
    expect(s.peersByNote.size).toBe(0);
  });
});

describe("presence seenAt and TTL prune", () => {
  it("keeps the heartbeat and TTL constants aligned with the Rust session", () => {
    expect(PRESENCE_HEARTBEAT_MS).toBe(15_000);
    expect(PRESENCE_TTL_MS).toBe(30_000);
  });

  it("records seenAt on upsert/presence/join and refreshes it on each frame", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a", frameType: "join" }), 1000);
    expect(s.seenByNote?.get("note-1")?.get("a")).toBe(1000);
    s = awarenessUpsert(s, update({ actorId: "a", frameType: "presence" }), 2000);
    expect(s.seenByNote?.get("note-1")?.get("a")).toBe(2000);
    // The timestamp stays out of the Participant shape components compare.
    expect("seenAt" in (awarenessNotePeers(s, "note-1").get("a") ?? {})).toBe(false);
  });

  it("prunes peers across every note only once the TTL has elapsed", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a" }), 1_000);
    s = awarenessUpsert(s, update({ actorId: "b" }), 5_000);
    s = awarenessUpsert(s, update({ noteId: "note-2", actorId: "a" }), 1_000);

    // Inside TTL (one millisecond short): everyone stays.
    const inside = awarenessPrune(s, 1_000 + PRESENCE_TTL_MS - 1);
    expect(inside).toBe(s);
    expect(awarenessNotePeers(inside, "note-1").size).toBe(2);

    // At TTL, "a" expires on both notes while "b" (seen at 5000) survives.
    const at = awarenessPrune(s, 1_000 + PRESENCE_TTL_MS);
    expect([...awarenessNotePeers(at, "note-1").keys()]).toEqual(["b"]);
    expect(awarenessNotePeers(at, "note-2").size).toBe(0);
    expect(at.seenByNote?.has("note-2")).toBe(false);
    expect(at.seenByNote?.get("note-1")?.get("a")).toBeUndefined();
    expect(at.seenByNote?.get("note-1")?.get("b")).toBe(5_000);
  });

  it("a heartbeat refresh keeps a peer alive past the original TTL", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a" }), 1_000);
    // A re-announce/presence frame at +20 s refreshes seenAt...
    s = awarenessUpsert(s, update({ actorId: "a" }), 21_000);
    const pruned = awarenessPrune(s, 31_000);
    expect(awarenessNotePeers(pruned, "note-1").size).toBe(1);
    // ...and it drops at 30 s after the refresh, not after the first frame.
    expect(awarenessNotePeers(awarenessPrune(pruned, 51_000), "note-1").size).toBe(0);
  });

  it("prune preserves the stream-drop grace state", () => {
    let s = awarenessUpsert(EMPTY_AWARENESS, update({ actorId: "a" }), 1_000);
    s = awarenessOnDrop(s, 2_000);
    const pruned = awarenessPrune(s, 1_000 + PRESENCE_TTL_MS);
    expect(pruned.droppedAt).toBe(2_000);
    expect(awarenessNotePeers(pruned, "note-1").size).toBe(0);
  });
});
