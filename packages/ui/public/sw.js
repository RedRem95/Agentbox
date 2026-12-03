// agentbox service worker: the page for when the server can't be reached, web push
// notifications with answer buttons, and the number of open questions on the app icon.
// Nothing else is cached: the app always comes fresh from the server.
const OFFLINE = "/offline.html";
const CACHE = "agentbox-offline";

/** The offline page and the files it loads (their names change with every build). */
async function cacheOffline() {
  const res = await fetch(OFFLINE, { cache: "no-store" });
  if (!res.ok) return;
  const html = await res.clone().text();
  const files = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1]);
  const fresh = await caches.open(`${CACHE}-next`);
  await fresh.put(OFFLINE, res);
  await Promise.all(files.map((f) => fresh.add(f).catch(() => {})));
  // The fonts its stylesheets use (woff2 only: every browser that runs this reads it).
  for (const css of files.filter((f) => f.endsWith(".css"))) {
    const text = await (await fresh.match(css))?.text();
    const fonts = [...(text ?? "").matchAll(/url\((\/assets\/[^)]+\.woff2)\)/g)].map((m) => m[1]);
    await Promise.all(fonts.map((f) => fresh.add(f).catch(() => {})));
  }
  // Swap only once everything is in: a failed refresh keeps the last good copy.
  await caches.delete(CACHE);
  const done = await caches.open(CACHE);
  for (const req of await fresh.keys()) {
    const r = await fresh.match(req);
    if (r) await done.put(req, r);
  }
  await caches.delete(`${CACHE}-next`);
}

self.addEventListener("install", (event) => {
  event.waitUntil(cacheOffline().catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      self.registration.navigationPreload?.enable().catch(() => {}),
    ]),
  );
});

// The page asks for a refresh after each load, so the offline page matches the current build.
self.addEventListener("message", (event) => {
  if (event.data === "refresh-offline") event.waitUntil(cacheOffline().catch(() => {}));
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method === "GET" && new URL(req.url).origin === self.location.origin) {
    if (req.mode === "navigate") {
      event.respondWith(
        (async () => {
          try {
            return (await event.preloadResponse) || (await fetch(req));
          } catch {
            return (await caches.match(OFFLINE)) || Response.error();
          }
        })(),
      );
      return;
    }
    // The offline page's own files (hashed names: a cached copy is always the right one).
    if (new URL(req.url).pathname.startsWith("/assets/")) {
      event.respondWith(caches.match(req).then((r) => r || fetch(req)));
    }
  }
});

const setBadge = (n) => {
  if (typeof n !== "number" || !self.navigator.setAppBadge) return Promise.resolve();
  return (n > 0 ? self.navigator.setAppBadge(n) : self.navigator.clearAppBadge()).catch(() => {});
};

self.addEventListener("push", (event) => {
  let msg = { title: "agentbox", body: "", url: "/sessions" };
  try {
    msg = { ...msg, ...event.data.json() };
  } catch {
    // not JSON: keep the defaults
  }
  const max = self.Notification?.maxActions ?? 0;
  const actions = (msg.question?.actions ?? [])
    .slice(0, max)
    .map((a) => ({ action: `answer:${a.option}`, title: a.title }));
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(msg.title, {
        body: msg.body,
        tag: msg.tag,
        icon: "/icons/icon-192.png",
        badge: "/icons/badge-96.png",
        data: { url: msg.url, question: msg.question?.id ?? null },
        actions,
      }),
      setBadge(msg.badge),
    ]),
  );
});

async function open(url) {
  const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const c of list) {
    if ("focus" in c) {
      await c.focus();
      return c.navigate(url).catch(() => {});
    }
  }
  return self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url = "/sessions", question = null } = event.notification.data ?? {};
  const option = event.action?.startsWith("answer:") ? event.action.slice(7) : null;
  if (option === null || question === null) {
    event.waitUntil(open(url));
    return;
  }
  // Answered right from the notification, with the session cookie of this browser. When that
  // doesn't work (signed out, answered elsewhere), the page opens instead.
  event.waitUntil(
    fetch(`/api/v1/questions/${question}/answer`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ option }),
    })
      .then((r) => (r.ok ? undefined : open(url)))
      .catch(() => open(url)),
  );
});
