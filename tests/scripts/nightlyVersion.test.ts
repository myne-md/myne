import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  calendarVersion,
  nightlyVersion,
  stampMobile,
  stampTree,
} from "../../scripts/nightly-version.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/nightly-version.mjs", import.meta.url));

const roots: string[] = [];

function writeView(path: string, version: string): void {
  writeFileSync(
    path,
    JSON.stringify({ name: "myne", productName: "Myne", version }, null, 2) + "\n",
  );
}

function tempTree(): string {
  const root = mkdtempSync(join(tmpdir(), "myne-nightly-version-"));
  roots.push(root);
  mkdirSync(join(root, "src-tauri"), { recursive: true });
  mkdirSync(join(root, "mobile/src-tauri"), { recursive: true });
  writeView(join(root, "package.json"), "0.19.0");
  writeView(join(root, "src-tauri/tauri.conf.json"), "0.19.0");
  writeFileSync(join(root, "src-tauri/Cargo.toml"), '[package]\nname = "myne"\nversion = "0.19.0"\n');
  writeView(join(root, "mobile/package.json"), "0.19.0");
  writeView(join(root, "mobile/src-tauri/tauri.conf.json"), "0.19.0");
  writeFileSync(
    join(root, "mobile/src-tauri/Cargo.toml"),
    '[package]\nname = "myne-mobile"\nversion = "0.19.0"\n',
  );
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("nightly-version", () => {
  it("shapes the version as a calendar version, not the next release", () => {
    const version = nightlyVersion({
      at: "2026-12-05T21:42:00Z",
      sha: "88e8290174c208e8def51386b4f357fdc77e0451",
    });
    expect(version).toBe("2026.12.5-nightly.t2142.g88e8290");
    expect(version).not.toContain("0.19.0");
  });

  it("exposes the three-component marketing version TestFlight accepts", () => {
    expect(calendarVersion("2026-12-05T21:42:00Z")).toBe("2026.12.5");
    expect(calendarVersion("2026-12-06T00:05:00Z")).toBe("2026.12.6");
  });

  it("keeps a midnight time a valid SemVer identifier", () => {
    // `t0005`, not `0005`: a numeric identifier with leading zeros is invalid
    // SemVer, and the `t` prefix is what makes 00:05 sortable and valid.
    expect(nightlyVersion({ at: "2026-12-06T00:05:00Z", sha: "abcdef0123" })).toBe(
      "2026.12.6-nightly.t0005.gabcdef0",
    );
  });

  it("sorts later nights after earlier ones, including a one-digit day", () => {
    const first = nightlyVersion({ at: "2026-12-09T21:42:00Z", sha: "88e8290174" });
    const second = nightlyVersion({ at: "2026-12-10T00:05:00Z", sha: "abcdef0123" });
    const day = (version: string) => Number(version.split("-")[0].split(".")[2]);
    expect(day(first)).toBeLessThan(day(second));
  });

  it("refuses a bad timestamp or commit", () => {
    expect(() => nightlyVersion({ at: "not-a-date", sha: "88e8290" })).toThrow(/timestamp/);
    expect(() => nightlyVersion({ at: "2026-12-05T21:42:00Z", sha: "not-hex" })).toThrow(
      /commit/,
    );
  });

  it("stamps the desktop files and leaves mobile alone", () => {
    const root = tempTree();
    const version = "2026.12.5-nightly.t2142.g88e8290";
    stampTree(root, version);
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe(version);
    expect(
      JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).version,
    ).toBe(version);
    expect(readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8")).toContain(
      `version = "${version}"`,
    );
    expect(JSON.parse(readFileSync(join(root, "mobile/package.json"), "utf8")).version).toBe(
      "0.19.0",
    );
  });

  it("stamps through the CLI entrypoint", () => {
    // The CLI guard compares import.meta.url with pathToFileURL(argv[1]); on
    // Windows the old string concatenation made the guard false and the stamp
    // a silent no-op. This exercises the same entrypoint the workflow calls.
    const root = tempTree();
    const version = "2026.12.5-nightly.t2142.g88e8290";
    const output = execFileSync(
      process.execPath,
      [SCRIPT, "--root", root, "--stamp", version],
      { encoding: "utf8" },
    );
    expect(output.trim()).toBe(version);
    expect(JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).version).toBe(
      version,
    );
  });

  it("stamps the mobile tree with the TestFlight marketing version", () => {
    const root = tempTree();
    stampMobile(root, "2026.12.5");
    expect(JSON.parse(readFileSync(join(root, "mobile/package.json"), "utf8")).version).toBe(
      "2026.12.5",
    );
    expect(
      JSON.parse(readFileSync(join(root, "mobile/src-tauri/tauri.conf.json"), "utf8")).version,
    ).toBe("2026.12.5");
    expect(readFileSync(join(root, "mobile/src-tauri/Cargo.toml"), "utf8")).toContain(
      'version = "2026.12.5"',
    );
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe("0.19.0");
  });
});
