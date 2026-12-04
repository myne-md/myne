// Flow-logic: the Settings sheet's height on a TABLET. This is the viewport the
// defect shipped on: the panel hits the 80%-of-innerHeight cap here, so the
// element keeps an explicit px height and a long panel followed by Back left the
// sheet expanded (owner, 2026-12-04).

import { runSettingsSheetHeightSpec } from "../settings/sheet-height.shared";

runSettingsSheetHeightSpec();
