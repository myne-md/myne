#!/usr/bin/env node
// The one build-number allocator for iOS uploads.
//
// TestFlight refuses a CFBundleVersion that is not higher than the last build
// uploaded for the same marketing version (Apple TN2420). A hand-picked `.1`
// per release works only until a nightly has uploaded a higher number for that
// same version, so the nightly lane and the release runbook both read this:
// seconds since 2026-01-01 UTC. Monotonic, unique per second, and well inside
// `tauri ios build --build-number`'s u32.
const EPOCH_MS = Date.UTC(2026, 0, 1);
process.stdout.write(String(Math.floor((Date.now() - EPOCH_MS) / 1000)));
