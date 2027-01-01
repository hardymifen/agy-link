const CACHE_NAME = "agy-link-shell-v90";
const CACHE_PREFIX = "agy-link-shell-";
const NAV_NETWORK_TIMEOUT_MS = 2500;

async function cacheOrReuseAsset(cache, url, fetchInit) {
  const existing = await caches.match(url);
  if (existing && existing.ok) {
    await cache.put(url, existing.clone());
    return;
  }
  const res = await fetch(url, fetchInit);
  if (!res.ok) {
    throw new Error(`Failed to precache asset: ${url}`);
  }
  await cache.put(url, res);
}

async function precacheHtmlAndAssets(cache, htmlRes, reqUrl) {
  const html = await htmlRes.clone().text();
  const assetMatches = html.match(
    /(?:href|src)=["']([^"']*assets\/[^"'?]+\.(?:js|css))["']/g
  );
  if (assetMatches) {
    const urls = Array.from(
      new Set(
        assetMatches
          .map((m) => m.replace(/^(?:href|src)=["']|["']$/g, ""))
          .filter(Boolean)
      )
    );
    // Content-hashed /assets/* files are immutable: reuse matching entries from prior shell
    // caches or browser HTTP cache so unchanged vendor bundles never re-download on upgrades.
    await Promise.all(
      urls.map((u) => cacheOrReuseAsset(cache, u, { cache: "default" }))
    );
  }
  // Commit HTML only after all referenced JS/CSS assets are cached (atomic shell update).
  await cache.put(reqUrl || "./", htmlRes.clone());
}

self.addEventListener("install", (event) => {
  // Only activate immediately on very first install; upgrades wait for user prompt / explicit apply
  if (!self.registration.active) {
    self.skipWaiting();
  }
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      const staticUrls = [
        "./manifest.webmanifest",
        "./icons/icon.svg?v=2",
        "./icons/icon-192.png?v=2",
        "./icons/apple-touch-icon.png?v=2"
      ];
      try {
        // Fetch fresh shell HTML in parallel with reusing/fetching static icons & manifest
        const [, res] = await Promise.all([
          Promise.all(
            staticUrls.map((u) =>
              cacheOrReuseAsset(cache, u, {
                cache: u.includes("manifest") ? "no-cache" : "default"
              })
            )
          ),
          fetch("./", { cache: "no-store" })
        ]);
        if (!res.ok) {
          throw new Error(`Shell fetch HTTP ${res.status}`);
        }
        await precacheHtmlAndAssets(cache, res, "./");
      } catch (err) {
        // On upgrade, abort install if any asset fails so the prior working shell cache remains intact
        if (self.registration.active) {
          throw err;
        }
      }
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// A system notification sent by the paired computer (Web Push). The payload is encrypted for
// this browser by the computer itself; the push service only sees ciphertext.
self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = {};
  }
  const title = typeof data.title === "string" && data.title ? data.title : "AgyLink";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === "string" ? data.body : "",
      // Same conversation + same kind of event replaces the earlier notification.
      tag: typeof data.tag === "string" && data.tag ? data.tag : "agy-link",
      icon: "./icons/icon-192.png",
      data: {
        sessionId: typeof data.sessionId === "string" ? data.sessionId : "",
        deviceId: typeof data.deviceId === "string" ? data.deviceId : ""
      }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const deviceId = typeof data.deviceId === "string" ? data.deviceId : "";
  const targetUrl = new URL("./", self.location.href);
  if (sessionId) targetUrl.searchParams.set("session", sessionId);
  if (deviceId) targetUrl.searchParams.set("device", deviceId);

  const scopeUrl = (self.registration && self.registration.scope) || new URL("./", self.location.href).href;

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if (client.url && client.url.startsWith(scopeUrl) && "focus" in client) {
          await client.focus();
          client.postMessage({ type: "OPEN_SESSION", sessionId, deviceId });
          return undefined;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl.href);
      }
      return undefined;
    })
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.includes("/api/") ||
    url.pathname.endsWith("/ws") ||
    url.pathname.endsWith("/sw.js") ||
    url.pathname.endsWith("/version.json")
  ) {
    return;
  }

  // Explicit version checks bypass cache completely
  if (req.cache === "no-store") return;

  // Instant App-Shell response from the active versioned cache (0ms cold launch without white screen);
  // background version watcher (`pwa-update.ts`) polls `/version.json` and prompts cleanly on upgrades.
  if (
    req.mode === "navigate" ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("manifest.webmanifest")
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hasBypassQuery =
          url.searchParams.has("_upd") || url.searchParams.has("pair");
        const cached = (await cache.match(req)) || (await cache.match("./"));
        if (cached && !hasBypassQuery && !url.pathname.endsWith("manifest.webmanifest")) {
          return cached;
        }
        // Only abort a slow network navigation when a cached shell exists to fall back to;
        // on cold uncached boot, aborting at 2.5s only wastes a Funnel RTT and restarts from scratch.
        const useTimeout = Boolean(cached) && typeof AbortController !== "undefined";
        const controller = useTimeout ? new AbortController() : null;
        const timeoutId = controller
          ? setTimeout(() => controller.abort(), NAV_NETWORK_TIMEOUT_MS)
          : null;
        try {
          const networkRes = await fetch(
            req,
            controller ? { signal: controller.signal } : undefined
          );
          if (timeoutId) clearTimeout(timeoutId);
          if (networkRes && networkRes.ok) {
            if (req.mode === "navigate" || url.pathname.endsWith(".html")) {
              event.waitUntil(
                precacheHtmlAndAssets(cache, networkRes.clone(), req).catch(() => undefined)
              );
            } else {
              event.waitUntil(cache.put(req, networkRes.clone()).catch(() => undefined));
            }
            return networkRes;
          }
          return cached || networkRes;
        } catch {
          if (timeoutId) clearTimeout(timeoutId);
          if (cached) return cached;
          return fetch(req);
        }
      })
    );
    return;
  }

  if (url.pathname.includes("/assets/") || url.pathname.includes("/icons/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then(
          (cached) =>
            cached ||
            fetch(req).then((res) => {
              if (res && res.ok) {
                event.waitUntil(cache.put(req, res.clone()).catch(() => undefined));
              }
              return res;
            })
        )
      )
    );
  }
});
