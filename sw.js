/* SHIA PWA service worker (v0.4.0-mvp1): offline app shell, Web Push display, notification deep links, share_target.
   Private data is never put in Cache Storage (the snapshot lives in the page's IndexedDB on the device only).
   h1.2 update flow: the shell is installed with cache-busting reloads and only if app.js and index.html (which loads
   app.js?v=VERSION, so a new document never runs an old memory/HTTP-cached script) carry this worker's VERSION
   (a stale CDN/HTTP copy fails the install, so the previous worker stays and the update is retried); the document and
   app.js are served network-first (cached copy offline or after SHELL_TIMEOUT_MS); the page asks this worker its version; after an update open windows are reloaded once. */
const FILES = ["./", "./index.html", "./app.js", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./icon-180.png"];
const VERSION = "v0.4.0-mvp1";
const SHELL = "shia-shell-" + VERSION;
const SHELL_TIMEOUT_MS = 4000;
async function installShell() {
  // Fetched one at a time and fully read before the next request: parallel fetches whose bodies are left unread can
  // hold every HTTP/1.x connection to the host and stall the install (seen with the local ops server).
  const got = [];
  for (const f of FILES) {
    const r = await fetch(new Request(f + "?v=" + encodeURIComponent(VERSION), {cache: "reload"}));
    if (!r.ok) throw new Error("SHELL_FETCH_FAILED " + f + " " + r.status);
    got.push([f, await r.blob(), r.headers.get("Content-Type") || ""]);
  }
  const text = (name) => got.find(([f]) => f === name)[1].text();
  const js = await text("./app.js");
  const html = await text("./index.html");
  if (!js.includes('const VERSION = "' + VERSION + '"') || !html.includes('src="app.js?v=' + VERSION + '"')) throw new Error("SHELL_VERSION_MISMATCH: shell is not " + VERSION);
  const c = await caches.open(SHELL);  // opened only after the check: a refused install leaves no cache behind
  await Promise.all(got.map(([f, b, ct]) => c.put(new Request(f), new Response(b, {status: 200, headers: ct ? {"Content-Type": ct} : {}}))));
}
self.addEventListener("install", (e) => { e.waitUntil(installShell().then(() => self.skipWaiting())); });
function reloadWindows() {  // h1.2: after an update replaced an older shell, reload open windows once (never the input form)
  return self.clients.matchAll({type: "window"}).then((cs) => Promise.all(cs.filter((c) => c.navigate && !/#\/add/.test(c.url)).map((c) => {
    const u = new URL(c.url); u.searchParams.set("sw", VERSION);  // a different URL forces a full load (same URL + #fragment would not reload)
    return c.navigate(u.href).catch(() => null);
  })));
}
self.addEventListener("activate", (e) => {
  let updated = false;
  const done = caches.keys().then((ks) => {
    const old = ks.filter((k) => k !== SHELL);
    updated = old.some((k) => k.startsWith("shia-shell-"));
    return Promise.all(old.map((k) => caches.delete(k)));
  }).then(() => self.clients.claim());
  e.waitUntil(done);
  // deliberately NOT awaited inside waitUntil: the reload's navigation fetch waits for activation to finish (would deadlock)
  done.then(() => { if (updated) setTimeout(reloadWindows, 50); });
});
self.addEventListener("message", (e) => {
  if (e.data && e.data.type === "shia-version" && e.source) e.source.postMessage({type: "shia-version", version: VERSION, shell: SHELL});
});
function networkFirst(req) {
  const cached = () => caches.match(req, {ignoreSearch: true});
  const net = fetch(req.url, {cache: "no-cache", credentials: "same-origin"}).then((r) => (r && r.ok ? r : cached().then((c) => c || r)));
  const timeout = new Promise((res) => setTimeout(res, SHELL_TIMEOUT_MS)).then(() => cached()).then((c) => c || net);
  return Promise.race([net.catch(() => cached()), timeout]).then((r) => r || net);
}
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;          // API calls (GitHub/local API) go to the network
  if (u.pathname.includes("/api/")) return;
  if (u.pathname.endsWith("/share")) {                                                  // Android/desktop share_target -> intake form
    e.respondWith(Response.redirect("./#/add?" + new URLSearchParams({url: u.searchParams.get("url") || "", text: u.searchParams.get("text") || "", title: u.searchParams.get("title") || ""}).toString(), 303));
    return;
  }
  if (e.request.mode === "navigate" || /\/(index\.html|app\.js)?$/.test(u.pathname)) { e.respondWith(networkFirst(e.request)); return; }  // h1.2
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
