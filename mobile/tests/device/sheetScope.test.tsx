// @vitest-environment jsdom
//
// The sheet scope: a sheet is a modal, so it covers the window at the app root,
// but the design gallery renders whole screens inside a simulated device frame —
// there "the screen" is the frame, and a viewport-fixed scrim would paint over
// the gallery board instead of the phone it belongs to (myne#164).

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Sheet } from "../../src/components/misc";
import { DeviceFrame } from "../../src/device";

const overlay = (container: HTMLElement) =>
  container.querySelector('[data-overlay="modal"]') as HTMLElement | null;

describe("SheetScope", () => {
  it("anchors a sheet to the window at the app root", () => {
    const { container } = render(<Sheet>body</Sheet>);
    expect(overlay(container)?.style.position).toBe("fixed");
  });

  it("anchors a sheet to the simulated frame in the design gallery", () => {
    const { container } = render(
      <DeviceFrame platform="ios">
        <Sheet>body</Sheet>
      </DeviceFrame>,
    );
    expect(overlay(container)?.style.position).toBe("absolute");
  });
});
