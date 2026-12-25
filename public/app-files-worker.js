// Opens the desktop app's page of a server that does not answer, from the files that page kept (src/lib/app-files.ts).
// It only reads what is kept, never adds to it, and removes what is not of the build that the server sends. A page that came
// from the server gets its files from the server too. Every request that is not for the page "/" or one of the kept files
// goes to the server untouched: /api/, attachments, published pages, bots' pages and sign-in pages.
const KEPT = "seira-app-files:", LIST = "/app-files.json", PAGE = "/", PAGE_WITHIN_MS = 1_000, SETTLED_MS = 10_000;
/** On the page load that goes back to a server the window left a moment ago (electron/just-left.mjs), with the time of it. No
 * page or link can add it, but the browser sends it again when the person reloads that page later, and then it is too old.
 * The kept page opens at once, and what the server sends is looked at as ever. */
const BACK = "x-seira-back", BACK_FOR_MS = 5_000;
const goesBack = (request) => { const since = Date.now() - Number(request.headers.get(BACK)); return since >= 0 && since < BACK_FOR_MS; };
/** The windows whose page came from the kept files. Forgotten when the browser stops this worker: `file` still finds them. */
const opened = new Set();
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

/** The server's page names its build, and kept files of another build go. This does not wait for the kept page to find out.
 * A server that went back to a version without kept files names none: its page has no code that would remove this worker. */
async function look(response) {
  if (response.type !== "basic" || response.status !== 200) return;
  const build = /<meta name="seira-app-files" content="([0-9a-f]{64})"/.exec(await response.text())?.[1];
  for (const name of await caches.keys()) if (name.startsWith(KEPT) && name !== KEPT + build) await caches.delete(name);
  if (!build) await self.registration.unregister();
}

async function page(event) {
  const { request } = event;
  let timer;
  const answer = fetch(request).then((response) => (response.status >= 500 ? { failed: response } : { response }), (error) => ({ error }));
  const first = goesBack(request) ? null : await Promise.race([answer, new Promise((done) => { timer = setTimeout(done, PAGE_WITHIN_MS, null); })]);
  clearTimeout(timer);
  if (first?.response) {
    event.waitUntil(look(first.response.clone()).catch(() => {}));
    return first.response;
  }
  const mine = await kept().then((files) => files?.match(PAGE)).catch(() => undefined);
  if (mine) {
    opened.add(event.resultingClientId);
    // Late, but it is the server's page. The kept one still loads its files.
    event.waitUntil(answer.then(async (late) => {
      if (!late.response) return;
      await new Promise((done) => { setTimeout(done, SETTLED_MS); });
      await look(late.response);
    }).catch(() => {}));
    return mine;
  }
  const last = first ?? await answer;
  if (last.error) throw last.error;
  return last.response ?? last.failed;
}

async function file({ request, clientId }, path) {
  const mine = () => kept().then((files) => files?.match(path)).catch(() => undefined);
  const first = opened.has(clientId) ? await mine() : undefined;
  if (first) return first;
  const answer = await fetch(request).catch((error) => ({ error }));
  if (answer.ok) return answer;
  const instead = await mine();
  if (instead) return instead;
  if (answer.error) throw answer.error;
  return answer;
}

self.addEventListener("install", () => { void self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(self.clients.claim()); });
self.addEventListener("fetch", (event) => {
  const { request } = event, url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    if (request.destination === "document" && url.pathname === PAGE) event.respondWith(page(event));
  } else if (!url.search && FILE.test(url.pathname) && !request.headers.has("range")) event.respondWith(file(event, url.pathname));
});
