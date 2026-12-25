// Opens the desktop app's page of a server that does not answer, from the files that page kept (src/lib/app-files.ts).
// It only reads what is kept, never adds to it, and removes all of it when the server sends a page that keeps no files. Every request that is not for the page "/" or one of the kept files
// goes to the server untouched: /api/, attachments, published pages, bots' pages and sign-in pages.
const KEPT = "seira-app-files:", LIST = "/app-files.json", PAGE = "/", PAGE_WITHIN_MS = 1_000;
const FILE = /^\/(?:assets\/[\w.-]+|[\w-]+\.(?:svg|png|webmanifest))$/;

/** The kept files, once the copying of them was finished: the list goes in last. */
async function kept() {
  for (const name of await caches.keys()) {
    if (!name.startsWith(KEPT)) continue;
    const files = await caches.open(name);
    if (await files.match(LIST)) return files;
  }
  return null;
}

/** A server that went back to a version without kept files: its page has no code that would remove this worker. */
async function look(response) {
  if (response.status !== 200 || (await response.text()).includes('<meta name="seira-app-files"')) return;
  for (const name of await caches.keys()) if (name.startsWith(KEPT)) await caches.delete(name);
  await self.registration.unregister();
}

async function page(event) {
  const { request } = event;
  let timer;
  const answer = fetch(request).then((response) => (response.status >= 500 ? { failed: response } : { response }), (error) => ({ error }));
  const first = await Promise.race([answer, new Promise((done) => { timer = setTimeout(done, PAGE_WITHIN_MS, null); })]);
  clearTimeout(timer);
  if (first?.response) {
    if (first.response.type === "basic") event.waitUntil(look(first.response.clone()).catch(() => {}));
    return first.response;
  }
  const mine = await kept().then((files) => files?.match(PAGE)).catch(() => undefined);
  if (mine) return mine;
  const last = first ?? await answer;
  if (last.error) throw last.error;
  return last.response ?? last.failed;
}

async function file(request, path) {
  const mine = await kept().then((files) => files?.match(path)).catch(() => undefined);
  return mine ?? fetch(request);
}

self.addEventListener("install", () => { void self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener("fetch", (event) => {
  const { request } = event, url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (request.destination === "document" && url.pathname === PAGE) event.respondWith(page(event));
  } else if (!url.search && FILE.test(url.pathname) && !request.headers.has("range")) event.respondWith(file(request, url.pathname));
});
