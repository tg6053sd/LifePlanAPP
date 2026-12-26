// オフラインでも画面がすぐ開くように、画面のファイルだけキャッシュする（データは毎回サーバーから）
const CACHE = "kakeibo-v23";
const SHELL = ["/", "/app.js", "/receipt-parse.mjs", "/categories.mjs", "/mf-import.mjs", "/receipt.js", "/style.css", "/manifest.webmanifest", "/icon-192.png"];

self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) =>
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()))
);
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  // 新しい版を優先し、つながらないときだけキャッシュを使う
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});

// 毎月の支払い（毎朝9時）と、ETCの新しい明細の通知（サーバーが送る Web Push）
self.addEventListener("push", (e) => {
  let m = {};
  try {
    m = e.data?.json() ?? {};
  } catch {
    m = { body: e.data?.text() };
  }
  e.waitUntil(
    self.registration.showNotification(m.title ?? "わが家の予算", {
      body: m.body ?? "",
      tag: m.tag,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: m.url ?? "/" },
    })
  );
});

// 通知をタップしたら、開いているアプリをその画面にする（無ければ開く）
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = e.notification.data?.url ?? "/";
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const c = list.find((x) => new URL(x.url).origin === location.origin);
      if (c) {
        c.postMessage({ open: new URL(url, location.origin).searchParams.get("open") });
        return c.focus();
      }
      return self.clients.openWindow(url);
    })
  );
});
