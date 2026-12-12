import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

/** Runs public/sw.js in a stand-in worker scope and returns its event listeners. */
function loadServiceWorker() {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const posted: unknown[] = [];
  const opened: string[] = [];
  let windows: Array<{ url: string; focus: () => Promise<void>; postMessage: (m: unknown) => void }> = [];
  const self = {
    location: { href: "https://relay.example.net/agy/sw.js", origin: "https://relay.example.net" },
    registration: {
      scope: "https://relay.example.net/agy/",
      showNotification: async (title: string, options: Record<string, unknown>) => {
        shown.push({ title, options });
      }
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url: string) => {
        opened.push(url);
      },
      claim: async () => undefined
    },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    skipWaiting: async () => undefined
  };
  const source = fs.readFileSync(
    fileURLToPath(new URL("../public/sw.js", import.meta.url)),
    "utf8"
  );
  vm.runInNewContext(source, { self, URL, caches: {}, fetch: () => undefined, console });
  return {
    listeners,
    shown,
    posted,
    opened,
    setWindows(open: boolean) {
      windows = open
        ? [
            {
              url: "https://relay.example.net/agy/",
              focus: async () => undefined,
              postMessage: (m) => posted.push(m)
            }
          ]
        : [];
    }
  };
}

/** Objects made inside the worker scope have that scope's prototypes: compare by value. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Dispatches an event and waits for what the handler passed to waitUntil. */
async function dispatch(fn: (event: unknown) => void, event: Record<string, unknown>) {
  let pending: Promise<unknown> = Promise.resolve();
  fn({ ...event, waitUntil: (p: Promise<unknown>) => (pending = p) });
  await pending;
}

test("a push from the computer becomes a notification that opens its conversation", async () => {
  const sw = loadServiceWorker();
  const push = sw.listeners.get("push");
  const click = sw.listeners.get("notificationclick");
  assert.ok(push && click, "sw.js handles push and notificationclick");

  // The payload shape is what the daemon sends (WebPushAlert in apps/daemon/src/web-push.ts).
  const alert = {
    title: "等待手机核准: 运行命令",
    body: "pnpm install",
    sessionId: "11111111-1111-4111-8111-111111111111",
    deviceId: "device-1",
    tag: "permission:11111111-1111-4111-8111-111111111111"
  };
  await dispatch(push, { data: { json: () => alert } });
  assert.equal(sw.shown.length, 1);
  assert.equal(sw.shown[0]!.title, alert.title);
  assert.equal(sw.shown[0]!.options.body, alert.body);
  assert.equal(sw.shown[0]!.options.tag, alert.tag);
  assert.deepEqual(plain(sw.shown[0]!.options.data), {
    sessionId: alert.sessionId,
    deviceId: alert.deviceId
  });

  // The app is open: it is focused and told which conversation to show.
  sw.setWindows(true);
  let closed = false;
  await dispatch(click, {
    notification: { close: () => (closed = true), data: sw.shown[0]!.options.data }
  });
  assert.equal(closed, true);
  assert.deepEqual(plain(sw.posted), [
    { type: "OPEN_SESSION", sessionId: alert.sessionId, deviceId: alert.deviceId }
  ]);

  // The app is closed: it is opened on that conversation.
  sw.setWindows(false);
  await dispatch(click, {
    notification: { close: () => undefined, data: sw.shown[0]!.options.data }
  });
  assert.equal(sw.opened.length, 1);
  const url = new URL(sw.opened[0]!);
  assert.equal(url.pathname, "/agy/");
  assert.equal(url.searchParams.get("session"), alert.sessionId);
  assert.equal(url.searchParams.get("device"), alert.deviceId);
});

test("a push that cannot be read still shows a notification", async () => {
  // iOS withdraws the subscription of an app that receives pushes without showing anything.
  const sw = loadServiceWorker();
  const push = sw.listeners.get("push")!;
  await dispatch(push, {
    data: {
      json: () => {
        throw new Error("not json");
      }
    }
  });
  await dispatch(push, { data: null });
  await dispatch(push, { data: { json: () => ({ title: 42, body: null }) } });
  assert.equal(sw.shown.length, 3);
  for (const n of sw.shown) {
    assert.equal(n.title, "AgyLink");
    assert.equal(n.options.body, "");
    assert.equal(n.options.tag, "agy-link");
  }
});
