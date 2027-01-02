// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "../../platform/core";
import { listen } from "../../platform/event";

type PinSource = "platform_trust_store" | null;

export interface SyncEndpointSnapshot {
  loaded: boolean;
  endpointUrl: string | null;
  inviteCode: string | null;
  pinSource: PinSource;
}

const DEFAULT_SNAPSHOT: SyncEndpointSnapshot = {
  loaded: false,
  endpointUrl: null,
  inviteCode: null,
  pinSource: null,
};

let snapshot: SyncEndpointSnapshot = DEFAULT_SNAPSHOT;
let readSequence = 0;
let latestRead = 0;
let queue: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function sameSnapshot(a: SyncEndpointSnapshot, b: SyncEndpointSnapshot): boolean {
  return (
    a.loaded === b.loaded &&
    a.endpointUrl === b.endpointUrl &&
    a.inviteCode === b.inviteCode &&
    a.pinSource === b.pinSource
  );
}

function subscribeSyncEndpoint(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSyncEndpointSnapshot(): SyncEndpointSnapshot {
  return snapshot;
}

function publishSnapshot(next: SyncEndpointSnapshot): void {
  if (sameSnapshot(snapshot, next)) return;
  snapshot = next;
  emit();
}

export function refreshSyncEndpoint(): Promise<void> {
  const read = ++readSequence;
  latestRead = read;
  const run = queue.then(async () => {
    if (read !== latestRead) return;
    try {
      const view = await invoke<
        {
          endpoint_url: string | null;
          invite_code: string | null;
          pin_source: PinSource;
        } | null
      >("plugin:sync|sync_get_endpoint");
      if (read !== latestRead) return;
      publishSnapshot({
        loaded: true,
        endpointUrl: view?.endpoint_url ?? null,
        inviteCode: view?.invite_code ?? null,
        pinSource: view?.pin_source ?? null,
      });
    } catch {
      // A failed read keeps the prior snapshot.
    }
  });
  queue = run;
  return run;
}

export function resetSyncEndpointState(): void {
  latestRead = ++readSequence;
  queue = Promise.resolve();
  publishSnapshot(DEFAULT_SNAPSHOT);
}

export function useSyncEndpoint(): SyncEndpointSnapshot {
  const value = useSyncExternalStore(
    subscribeSyncEndpoint,
    getSyncEndpointSnapshot,
    getSyncEndpointSnapshot,
  );
  useEffect(() => {
    void refreshSyncEndpoint();
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      try {
        const handle = await listen("sync://endpoint-changed", () => {
          void refreshSyncEndpoint();
        });
        if (cancelled) handle();
        else unlisten = handle;
      } catch {
        // Not inside Tauri: no endpoint-changed channel.
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);
  return value;
}
