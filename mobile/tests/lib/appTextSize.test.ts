// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyAppTextSize, appTextSizePercent } from "../../src/lib/appTextSize";

describe("appTextSize", () => {
  it("maps the existing text-size presets to app-wide chrome scale", () => {
    expect(appTextSizePercent("sm")).toBe(100);
    expect(appTextSizePercent("md")).toBe(100);
    expect(appTextSizePercent("lg")).toBe(115);
    expect(appTextSizePercent("xl")).toBe(130);
    expect(appTextSizePercent(null)).toBe(100);
    expect(appTextSizePercent("unknown")).toBe(100);
  });

  it("sets the root text-size adjustment and restores it on cleanup", () => {
    const root = document.createElement("div");
    const cleanup = applyAppTextSize(root, "xl");
    expect(root.style.getPropertyValue("-webkit-text-size-adjust")).toBe("130%");
    cleanup();
    expect(root.style.getPropertyValue("-webkit-text-size-adjust")).toBe("");
  });
});
