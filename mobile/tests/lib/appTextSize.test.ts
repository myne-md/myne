// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyAppTextSize, appTextSizePercent } from "../../src/lib/appTextSize";
import MOBILE_CSS from "../../src/styles/mobile.css?raw";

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

  it("is not overridden by a direct 100% rule on body or #root", () => {
    const style = document.createElement("style");
    style.textContent = MOBILE_CSS;
    document.head.appendChild(style);
    document.body.innerHTML = `<div id="root"><p id="inner">hi</p></div>`;
    const cleanup = applyAppTextSize(document.documentElement, "xl");
    expect(window.getComputedStyle(document.documentElement).getPropertyValue("-webkit-text-size-adjust")).toBe("130%");
    expect(window.getComputedStyle(document.body).getPropertyValue("-webkit-text-size-adjust")).not.toBe("100%");
    const root = document.getElementById("root")!;
    expect(window.getComputedStyle(root).getPropertyValue("-webkit-text-size-adjust")).not.toBe("100%");
    cleanup();
    style.remove();
    document.body.innerHTML = "";
  });
});
