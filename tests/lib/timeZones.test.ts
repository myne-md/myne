// Time zones (decisions/storage/0806, superseding 0797).
//
// Two claims are under test and they are the whole of this module. The first is
// that a zone is only ever INTERPRETED: the list, the labels and the axis's
// second clock are derived from `Intl`, and nothing here needs a table to keep
// current. The second is that the axis reads the same instant twice, in the
// reader's zone and on the device's own clock, and says nothing at all when the
// two agree.

import { describe, expect, it } from "vitest";
import {
  axisDeviceClocks,
  cityOf,
  deviceZone,
  offsetLabel,
  zoneChoices,
  zoneLabel,
} from "../../src/lib/timeZones";

describe("labels", () => {
  it("names a zone by its city, from the identifier itself", () => {
    expect(cityOf("Europe/Istanbul")).toBe("Istanbul");
    expect(cityOf("America/Argentina/Buenos_Aires")).toBe("Buenos Aires");
  });

  it("prints an offset as minutes, so half-hour zones are not rounded", () => {
    expect(offsetLabel(180)).toBe("UTC+03:00");
    expect(offsetLabel(0)).toBe("UTC+00:00");
    expect(offsetLabel(-210)).toBe("UTC-03:30");
    expect(offsetLabel(345)).toBe("UTC+05:45");
  });

  it("leads with the offset and keeps the identifier searchable behind it", () => {
    // November: Istanbul is UTC+3 and London is on GMT.
    expect(zoneLabel("Europe/Istanbul", new Date("2026-11-05T12:00:00Z"))).toBe("UTC+03:00 · Istanbul");
    // August: London is on BST, which is the point of computing the offset rather
    // than storing it.
    expect(zoneLabel("Europe/London", new Date("2026-08-05T12:00:00Z"))).toBe("UTC+01:00 · London");
  });
});

describe("the list the picker offers", () => {
  const choices = zoneChoices(new Date("2026-11-05T12:00:00Z"));

  it("carries the zone a reader is most likely to want, and the fixed one", () => {
    const values = choices.map((choice) => choice.value);
    expect(values).toContain("Europe/Istanbul");
    // `UTC` is resolvable but NOT enumerable: `supportedValuesOf` omits fixed
    // offsets, so the list adds it back.
    expect(values).toContain("UTC");
  });

  it("is ordered by offset, so 'the zone next to mine' is a glance", () => {
    const offsets = choices.map((choice) => {
      const match = /^UTC([+-])(\d{2}):(\d{2})/.exec(choice.label);
      expect(match, `${choice.value} has no offset in its label`).not.toBeNull();
      const minutes = Number(match![2]) * 60 + Number(match![3]);
      return match![1] === "-" ? -minutes : minutes;
    });
    for (let index = 1; index < offsets.length; index += 1) {
      expect(offsets[index]).toBeGreaterThanOrEqual(offsets[index - 1]);
    }
  });

  it("is long enough to need a search box, which is why the control has one", () => {
    expect(choices.length).toBeGreaterThan(100);
  });
});

describe("the second clock on the axis", () => {
  it("reads each hour of the reader's zone on the device's own clock", () => {
    const clocks = axisDeviceClocks("2026-11-05", "Europe/Istanbul", "Europe/London");
    expect(clocks).toHaveLength(24);
    // 09:00 in Istanbul is 06:00 in London (UTC+3 against UTC+0).
    expect(clocks[9]).toBe("06:00");
    expect(clocks[0]).toBe("21:00");
  });

  it("keeps the minutes of a zone that is not a whole hour away", () => {
    // Kathmandu is UTC+05:45, so its labels land on :15 in London.
    const clocks = axisDeviceClocks("2026-11-05", "Asia/Kathmandu", "Europe/London");
    expect(clocks[9]).toBe("03:15");
  });

  it("follows daylight saving, because the offset is read at that instant", () => {
    const winter = axisDeviceClocks("2026-11-05", "Europe/Istanbul", "Europe/London");
    const summer = axisDeviceClocks("2026-08-05", "Europe/Istanbul", "Europe/London");
    // London is GMT in November and BST in August: the same Istanbul hour reads an
    // hour differently, which a stored offset table would get wrong for half a year.
    expect(winter[9]).toBe("06:00");
    expect(summer[9]).toBe("07:00");
  });

  it("says nothing when the two zones agree", () => {
    expect(axisDeviceClocks("2026-11-05", "Europe/Istanbul", "Europe/Istanbul").every((c) => c === null)).toBe(true);
    expect(axisDeviceClocks("2026-11-05", "", "Europe/Istanbul").every((c) => c === null)).toBe(true);
  });

  it("answers nothing for a zone this runtime cannot resolve, instead of throwing", () => {
    // `protocol.md` §9.5.2 decodes an unknown zone as unset, and the stored value
    // can be one ANOTHER device adopted: its ICU may know a zone this one does not.
    // A RangeError out of here reaches a render, which is how the whole calendar
    // would blank on a value the vault is allowed to hold.
    expect(() => zoneLabel("Mars/Olympus", new Date("2026-11-05T12:00:00Z"))).not.toThrow();
    expect(zoneLabel("Mars/Olympus", new Date("2026-11-05T12:00:00Z"))).toBe("Olympus");
    expect(axisDeviceClocks("2026-11-05", "Mars/Olympus", "Europe/Berlin").every((c) => c === null)).toBe(true);
    expect(axisDeviceClocks("2026-11-05", "Europe/Berlin", "Mars/Olympus").every((c) => c === null)).toBe(true);
  });

  it("names the device's zone", () => {
    expect(deviceZone()).not.toBe("");
  });
});
