import test from "node:test";
import assert from "node:assert/strict";
import { generateIdentityKeyPair, importPrivateKey } from "@agy-link/protocol";
import {
  IdentityStorageUnavailableError,
  loadOrCreateClientProfile
} from "../src/store/crypto-store.ts";

function installMockStorage(options: {
  initialLs?: Record<string, string>;
  onOpen: (attempt: number) => {
    failOpen?: Error;
    initialValue?: unknown;
    failGet?: Error;
    onPut?: (val: unknown) => void;
  };
}) {
  const g = globalThis as Record<string, unknown>;
  const prevLs = g.localStorage;
  const prevIdb = g.indexedDB;

  const lsMap = new Map<string, string>(Object.entries(options.initialLs ?? {}));
  g.localStorage = {
    getItem: (k: string) => lsMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      lsMap.set(k, v);
    },
    removeItem: (k: string) => {
      lsMap.delete(k);
    }
  };

  let attempt = 0;
  let storedVal: unknown = undefined;

  g.indexedDB = {
    open: () => {
      attempt += 1;
      const curAttempt = attempt;
      const behavior = options.onOpen(curAttempt);
      if ("initialValue" in behavior && storedVal === undefined) {
        storedVal = behavior.initialValue;
      }
      const req: Record<string, unknown> = {
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => undefined,
          close: () => undefined,
          transaction: (_storeName: string, mode: string) => {
            const tx: Record<string, unknown> = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              error: null,
              objectStore: () => ({
                get: () => {
                  const getReq: Record<string, unknown> = {
                    result: undefined,
                    error: null,
                    onsuccess: null,
                    onerror: null
                  };
                  queueMicrotask(() => {
                    if (behavior.failGet) {
                      getReq.error = behavior.failGet;
                      (getReq.onerror as (() => void) | null)?.();
                      return;
                    }
                    getReq.result = storedVal;
                    (getReq.onsuccess as (() => void) | null)?.();
                  });
                  return getReq;
                },
                put: (val: unknown) => {
                  queueMicrotask(() => {
                    storedVal = val;
                    behavior.onPut?.(val);
                    if (mode === "readwrite") {
                      (tx.oncomplete as (() => void) | null)?.();
                    }
                  });
                }
              })
            };
            return tx;
          }
        },
        error: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        onupgradeneeded: null
      };

      queueMicrotask(() => {
        if (behavior.failOpen) {
          req.error = behavior.failOpen;
          (req.onerror as (() => void) | null)?.();
        } else {
          (req.onsuccess as (() => void) | null)?.();
        }
      });

      return req;
    }
  };

  return {
    lsMap,
    getStoredVal: () => storedVal,
    getAttemptCount: () => attempt,
    restore: () => {
      if (prevLs === undefined) delete g.localStorage;
      else g.localStorage = prevLs;
      if (prevIdb === undefined) delete g.indexedDB;
      else g.indexedDB = prevIdb;
    }
  };
}

test("loadOrCreateClientProfile retries transient IndexedDB failures and preserves paired devices", async () => {
  const kp = await generateIdentityKeyPair();
  const privKey = await importPrivateKey(kp.privateJwk, false);
  const existingRecord = {
    clientId: "client-existing-1",
    clientName: "iPhone / iPad",
    publicJwk: kp.publicJwk,
    privateKey: privKey
  };
  const pairedJson = JSON.stringify([{ deviceId: "dev-1", deviceName: "Mac mini" }]);

  const env = installMockStorage({
    initialLs: {
      agy_link_client_profile_v1: JSON.stringify({
        clientId: "client-existing-1",
        clientName: "iPhone / iPad",
        identityKeyPair: { publicJwk: kp.publicJwk }
      }),
      agy_link_paired_devices_v1: pairedJson,
      agy_link_active_device_v1: "dev-1"
    },
    onOpen: (attempt) =>
      attempt <= 2
        ? { failOpen: new Error("Transient IDB lock") }
        : { initialValue: existingRecord }
  });

  try {
    const profile = await loadOrCreateClientProfile({ retryDelayMs: 0 });
    assert.equal(profile.clientId, "client-existing-1");
    assert.equal(env.getAttemptCount(), 3);
    assert.equal(env.lsMap.get("agy_link_paired_devices_v1"), pairedJson);
    assert.equal(env.lsMap.get("agy_link_active_device_v1"), "dev-1");
  } finally {
    env.restore();
  }
});

test("loadOrCreateClientProfile throws IdentityStorageUnavailableError without wiping pairings when IndexedDB keeps failing", async () => {
  const kp = await generateIdentityKeyPair();
  const pairedJson = JSON.stringify([{ deviceId: "dev-1", deviceName: "Mac mini" }]);
  const markerJson = JSON.stringify({
    clientId: "client-existing-2",
    clientName: "iPhone / iPad",
    identityKeyPair: { publicJwk: kp.publicJwk }
  });

  const env = installMockStorage({
    initialLs: {
      agy_link_client_profile_v1: markerJson,
      agy_link_paired_devices_v1: pairedJson,
      agy_link_active_device_v1: "dev-1"
    },
    onOpen: () => ({ failOpen: new Error("IDB unavailable") })
  });

  try {
    await assert.rejects(
      () => loadOrCreateClientProfile({ retryDelayMs: 0 }),
      IdentityStorageUnavailableError
    );
    assert.equal(env.lsMap.get("agy_link_paired_devices_v1"), pairedJson);
    assert.equal(env.lsMap.get("agy_link_active_device_v1"), "dev-1");
    assert.equal(env.lsMap.get("agy_link_client_profile_v1"), markerJson);
  } finally {
    env.restore();
  }
});

test("loadOrCreateClientProfile clears stale pairings and rotates identity only when both reads confirm IndexedDB is empty", async () => {
  const kp = await generateIdentityKeyPair();
  const env = installMockStorage({
    initialLs: {
      agy_link_client_profile_v1: JSON.stringify({
        clientId: "client-wiped",
        clientName: "iPhone / iPad",
        identityKeyPair: { publicJwk: kp.publicJwk }
      }),
      agy_link_paired_devices_v1: JSON.stringify([{ deviceId: "dev-1", deviceName: "Mac mini" }]),
      agy_link_active_device_v1: "dev-1"
    },
    onOpen: () => ({ initialValue: undefined })
  });

  try {
    const profile = await loadOrCreateClientProfile({ retryDelayMs: 0 });
    assert.notEqual(profile.clientId, "client-wiped");
    assert.equal(env.lsMap.has("agy_link_paired_devices_v1"), false);
    assert.equal(env.lsMap.has("agy_link_active_device_v1"), false);
    assert.ok(env.getStoredVal());
  } finally {
    env.restore();
  }
});

test("loadOrCreateClientProfile creates and persists a fresh identity on a clean browser", async () => {
  const env = installMockStorage({
    initialLs: {},
    onOpen: () => ({ initialValue: undefined })
  });

  try {
    const profile = await loadOrCreateClientProfile({ retryDelayMs: 0 });
    assert.ok(profile.clientId);
    assert.ok(env.getStoredVal());
    assert.ok(env.lsMap.get("agy_link_client_profile_v1"));
  } finally {
    env.restore();
  }
});
