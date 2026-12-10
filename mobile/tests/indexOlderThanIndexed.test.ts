import { describe, expect, it } from "vitest";
import { isOlderThanIndexed } from "../src/lib/indices-extract";

const stamped = (iso: string, body = "body") => `---\nupdated: ${iso}\n---\n\n${body}\n`;
const OLD = stamped("2026-12-10T10:00:00.000Z");
const NEW = stamped("2026-12-10T11:00:00.000Z");

describe("isOlderThanIndexed", () => {
  it("keeps the newer indexed record over an older read", () => {
    expect(isOlderThanIndexed(OLD, NEW)).toBe(true);
  });

  it("accepts a read newer than the indexed record", () => {
    expect(isOlderThanIndexed(NEW, OLD)).toBe(false);
  });

  it("accepts equal stamps and an absent indexed body", () => {
    expect(isOlderThanIndexed(NEW, NEW)).toBe(false);
    expect(isOlderThanIndexed(NEW, undefined)).toBe(false);
    expect(isOlderThanIndexed(OLD, OLD)).toBe(false);
  });

  it("treats an unstamped read as older than a stamped record", () => {
    expect(isOlderThanIndexed("---\ntitle: Bare\n---\n\nbody\n", NEW)).toBe(true);
  });

  it("does not compare when neither side carries a usable stamp", () => {
    expect(isOlderThanIndexed("---\ntitle: A\n---\n", "---\ntitle: B\n---\n")).toBe(false);
    expect(isOlderThanIndexed("not frontmatter", NEW)).toBe(true);
    expect(isOlderThanIndexed(NEW, "---\nupdated: not-a-date\n---\n")).toBe(false);
  });
});
