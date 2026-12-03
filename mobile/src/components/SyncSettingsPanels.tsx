// Mobile Sync settings panels — the wired counterparts of the SY-01/02/03/04/06/07
// gallery mocks (`src/screens/sync/`), rendered as drill-down panels inside the
// Settings sheet (MYND-459). Built directly against design tokens (no Penpot, owner
// directive; SYNC-48 gallery-mock authority). Each panel is self-contained and mounts
// its own hooks only while visible, so the device-roster poll (`useDevices`) does not
// run whenever Settings is merely open.
//
// Honesty discipline (SYNC-8/SYNC-42): every load-bearing enroll/revoke literal is
// imported VERBATIM from `@myne/copy` via `lib/load-bearing-copy` — never paraphrased.
// No per-device wall-clock string anywhere (AS6/AS15) — status is state, not a local
// timestamp. The cert-trust surface never claims "-PLUS"/channel-binding (cbind empty,
// R3 transport review-debt).
//
// ONE PANEL PER MODULE (audit 8.1 #22). This file was 1,412 lines holding all five
// panels, the 495-line devices panel among them. Each panel now lives beside this
// module, and the panel chrome they share lives in `./syncPanelChrome`. This file
// stays the import surface, so `./index` and the panel specs keep one path and the
// split stays a move rather than a rename.

export { SyncHubPanel, type SyncHubPanelProps } from "./SyncHubPanel";
export { SyncEndpointPanel } from "./SyncEndpointPanel";
export { SyncEnrollPanel, type SyncEnrollPanelProps } from "./SyncEnrollPanel";
export { SyncDevicesPanel } from "./SyncDevicesPanel";
export { SyncMembersPanel } from "./SyncMembersPanel";
