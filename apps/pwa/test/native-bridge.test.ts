import test from "node:test";
import assert from "node:assert/strict";
import {
  getNativeIOSState,
  isNativeIOSApp,
  notifyNativeTopColor,
  setNativeBiometricEnabled,
  setNativeRelockMinutes
} from "../src/utils/native-bridge.ts";

test("native-bridge detects standard browser vs native iOS shell and resolves bridge RPC calls", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;

  try {
    delete g.window;
    assert.equal(isNativeIOSApp(), false);
    assert.equal(getNativeIOSState(), null);

    const posted: Array<Record<string, unknown>> = [];
    const fakeWin: Record<string, unknown> = {
      __AGY_NATIVE_IOS__: {
        version: "1.0",
        biometricSupported: true,
        biometricEnabled: true,
        relockMinutes: 5
      },
      webkit: {
        messageHandlers: {
          agyNative: {
            postMessage: (msg: Record<string, unknown>) => {
              posted.push(msg);
              const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
              const resolve = fakeWin.__agyNativeResolve as
                | ((id: string, payload: unknown) => void)
                | undefined;
              if (reqId && resolve) {
                if (msg.action === "setBiometricEnabled") {
                  resolve(reqId, {
                    ok: true,
                    biometricEnabled: Boolean(msg.enabled)
                  });
                } else if (msg.action === "setRelockMinutes") {
                  resolve(reqId, {
                    ok: true,
                    relockMinutes: Number(msg.relockMinutes)
                  });
                }
              }
            }
          }
        }
      }
    };
    g.window = fakeWin;

    assert.equal(isNativeIOSApp(), true);
    assert.deepEqual(getNativeIOSState(), {
      version: "1.0",
      biometricSupported: true,
      biometricEnabled: true,
      relockMinutes: 5
    });

    const toggledOff = await setNativeBiometricEnabled(false);
    assert.deepEqual(toggledOff, { ok: true, enabled: false, error: undefined });
    assert.equal(getNativeIOSState()?.biometricEnabled, false);

    const relockUpdated = await setNativeRelockMinutes(1440);
    assert.deepEqual(relockUpdated, { ok: true, relockMinutes: 1440 });
    assert.equal(getNativeIOSState()?.relockMinutes, 1440);

    const immediateRelock = await setNativeRelockMinutes(0);
    assert.deepEqual(immediateRelock, { ok: true, relockMinutes: 0 });
    assert.equal(getNativeIOSState()?.relockMinutes, 0);

    notifyNativeTopColor("#f4f6fa");
    notifyNativeTopColor("#f4f6fa"); // deduplicated
    notifyNativeTopColor("#0b0e14");
    const colorMsgs = posted.filter((m) => m.action === "setTopColor");
    assert.equal(colorMsgs.length, 2);
    assert.equal(colorMsgs[0]?.hex, "#f4f6fa");
    assert.equal(colorMsgs[1]?.hex, "#0b0e14");
  } finally {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
  }
});
