/* SHIA PWA service worker (v0.4.0-h1): offline app shell, Web Push display, notification deep links, share_target.
   Private data is never put in Cache Storage (the snapshot lives in the page's IndexedDB on the device only). */
const SHELL = "shia-shell-v0.4.0-h1.1";  // h1.1: cache renamed only so installed PWAs fetch the corrected version label (cache-first shell)
const FILES = ["./", "./index.html", "./app.js", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./icon-180.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;          // API calls (GitHub/local API) go to the network
  if (u.pathname.includes("/api/")) return;
  if (u.pathname.endsWith("/share")) {                                                  // Android/desktop share_target -> intake form
    e.respondWith(Response.redirect("./#/add?" + new URLSearchParams({url: u.searchParams.get("url") || "", text: u.searchParams.get("text") || "", title: u.searchParams.get("title") || ""}).toString(), 303));
    return;
  }
  e.respondWith(caches.match(e.request, {ignoreSearch: true}).then((r) => r || fetch(e.request)));
});
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = {title: "SHIA", body: e.data ? e.data.text() : ""}; }
  const opts = {body: d.body || "", tag: d.tag || undefined, data: {url: d.url || "./#/", kind: d.kind || ""}, icon: "icon-192.png", badge: "icon-192.png"};
  e.waitUntil(Promise.allSettled([self.registration.showNotification(d.title || "SHIA", opts)]).then((r) => self.clients.matchAll({type: "window"})
    .then((cs) => cs.forEach((c) => c.postMessage({type: "push-received", payload: d, shown: r[0].status === "fulfilled", error: r[0].status === "rejected" ? String(r[0].reason) : null})))));
});
function openDeepLink(url) {
  const target = new URL(url || "./#/", self.registration.scope).href;
  return self.clients.matchAll({type: "window", includeUncontrolled: true}).then((cs) => {
    for (const c of cs) {
      if (c.url.startsWith(self.registration.scope)) return (c.navigate ? c.navigate(target) : Promise.resolve(c)).then((w) => Promise.resolve((w || c).focus()).catch(() => w || c));
    }
    return self.clients.openWindow(target);
  });
}
self.__shiaOpenDeepLink = openDeepLink; // exposed for automated tests (notification clicks cannot be simulated headless)
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(openDeepLink(e.notification.data && e.notification.data.url));
});
