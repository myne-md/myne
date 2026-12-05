import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { nightlyVersion, stampTree } from "../../scripts/nightly-version.mjs";

const roots: string[] = [];

function tempTree(): string {
  const root = mkdtempSync(join(tmpdir(), "myne-nightly-version-"));
  roots.push(root);
  mkdirSync(join(root, "src-tauri"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "myne", version: "0.19.0" }, null, 2) + "\n",
  );
  writeFileSync(
    join(root, "src-tauri/tauri.conf.json"),
    JSON.stringify({ productName: "Myne", version: "0.19.0" }, null, 2) + "\n",
  );
  writeFileSync(
    join(root, "src-tauri/Cargo.toml"),
    '[package]\nname = "myne"\nversion = "0.19.0"\n',
  );
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("nightly-version", () => {
  it("shapes the version as a pre-release of the committed release", () => {
    expect(
      nightlyVersion({
        base: "0.19.0",
        at: "2026-12-05T21:42:00Z",
        sha: "88e8290174c208e8def51386b4f357fdc77e0451",
      }),
    ).toBe("0.19.0-nightly.20261205.t2142.g88e8290");
  });

  it("keeps a midnight time a valid SemVer identifier", () => {
    // `t0005`, not `0005`: a numeric identifier with leading zeros is invalid
    // SemVer, and the `t` prefix is what makes 00:05 sortable and valid.
    expect(
      nightlyVersion({ base: "0.19.0", at: "2026-12-06T00:05:00Z", sha: "abcdef0123" }),
    ).toBe("0.19.0-nightly.20261206.t0005.gabcdef0");
  });

  it("sorts later nights after earlier ones", () => {
    const first = nightlyVersion({
      base: "0.19.0",
      at: "2026-12-05T21:42:00Z",
      sha: "88e8290174",
    });
    const second = nightlyVersion({
      base: "0.19.0",
      at: "2026-12-06T00:05:00Z",
      sha: "abcdef0123",
    });
    expect(first < second).toBe(true);
    expect(first.startsWith("0.19.0-")).toBe(true);
  });

  it("refuses a bad timestamp or commit", () => {
    expect(() =>
      nightlyVersion({ base: "0.19.0", at: "not-a-date", sha: "88e8290" }),
    ).toThrow(/timestamp/);
    expect(() =>
      nightlyVersion({ base: "0.19.0", at: "2026-12-05T21:42:00Z", sha: "not-hex" }),
    ).toThrow(/commit/);
  });

  it("stamps the three files that carry the version", () => {
    const root = tempTree();
    const version = "0.19.0-nightly.20261205.t2142.g88e8290";
    stampTree(root, version);
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe(version);
    expect(
      JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).version,
    ).toBe(version);
    expect(readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8")).toContain(
      `version = "${version}"`,
    );
  });
});
