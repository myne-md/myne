import type { ReactNode } from "react";
import type { Platform } from "../formfactor/PlatformContext";
import { SheetScope } from "../components/misc";
import { IOSFrame } from "./IOSFrame";
import { AndroidFrame } from "./AndroidFrame";
import { IPadFrame } from "./IPadFrame";

export { IOSFrame } from "./IOSFrame";
export { AndroidFrame } from "./AndroidFrame";
export { IPadFrame } from "./IPadFrame";
export { GlassPill, GlassIconButton } from "./glass";
export { IOSStatusBar, AndroidStatusBar } from "./StatusBars";
export { IOSKeyboard, AndroidKeyboard } from "./Keyboards";

/**
 * Unified device frame — renders the correct bezel for the platform. Phone
 * platforms (ios/android) take `keyboard`; iPad takes `orientation`.
 */
export function DeviceFrame({
  platform,
  children,
  dark = false,
  keyboard = false,
  orientation = "portrait",
}: {
  platform: Platform;
  children: ReactNode;
  dark?: boolean;
  keyboard?: boolean;
  orientation?: "portrait" | "landscape";
}) {
  // A simulated phone is its own screen: a sheet mounted inside it anchors to
  // the frame, not to the browser window (the design gallery's mocks).
  const framed = <SheetScope.Provider value={false}>{children}</SheetScope.Provider>;
  if (platform === "android") {
    return (
      <AndroidFrame dark={dark} keyboard={keyboard}>
        {framed}
      </AndroidFrame>
    );
  }
  if (platform === "ipad") {
    return (
      <IPadFrame dark={dark} orientation={orientation}>
        {framed}
      </IPadFrame>
    );
  }
  return (
    <IOSFrame dark={dark} keyboard={keyboard}>
      {framed}
    </IOSFrame>
  );
}
