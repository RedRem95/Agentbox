// agentbox service worker: shows web push notifications and opens the page they point to.
self.addEventListener("push", (event) => {
  let msg = { title: "agentbox", body: "", url: "/sessions", tag: undefined };
  try {
    msg = { ...msg, ...event.data.json() };
  } catch {
    // not JSON: keep the defaults
  }
  event.waitUntil(
    self.registration.showNotification(msg.title, {
      body: msg.body,
      tag: msg.tag,
      icon: "/favicon.svg",
      data: { url: msg.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url ?? "/sessions";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ("focus" in c) {
          c.navigate(url);
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
