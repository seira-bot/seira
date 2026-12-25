/** The app's own files of a server connected by hand, kept on this device so that its page opens while the server does not
 * answer. This page fetches and keeps them; public/app-files-worker.js only reads them. */
const KEPT = "seira-app-files:", LIST = "/app-files.json", PAGE = "/", WORKER = "/app-files-worker.js";
const LOADED_FOR = "seira.app-files-loaded";
/** The same paths as in the worker. */
const FILE = /^\/(?:assets\/[\w.-]+|[\w-]+\.(?:svg|png|webmanifest))$/;
const FILES_MAX = 400, AT_ONCE = 6, LIST_WITHIN_MS = 10_000;

interface FileList { build: string; page: string; files: string[] }

let ended = false;

const bridge = () => (typeof window === "undefined" ? undefined : window.ogb?.appFiles);
const here = () => typeof caches !== "undefined" && typeof navigator !== "undefined" && "serviceWorker" in navigator;
const keptNames = async () => (await caches.keys()).filter((name) => name.startsWith(KEPT));
const isHtml = (response: Response) => (response.headers.get("content-type") ?? "").includes("text/html");
const say = (ready: boolean) => bridge()?.ready(ready).catch(() => {});

/** True while the kept files' worker serves this page, so it may have opened without its server. */
export const openedWithKeptFiles = () => here() && Boolean(navigator.serviceWorker.controller);

/** Whether the app lets this page keep files. An app from before them does not know them, and one that has another server at
 * this address (this computer's own, where a tunnel used to end) refuses: what is still here must not open then. Undefined
 * when the app gave no answer, as while the person goes to another place: that is no refusal, and no permission either. */
export const appFilesAllowed = async (): Promise<boolean | undefined> => {
  const app = bridge();
  return app ? app.allowed().then((allowed) => allowed === true, () => undefined) : false;
};

/** Tells the app what the server answered about this page's session: it named a person, or not. */
export const tellSessionAnswer = (person: boolean) => bridge()?.answered?.(person).catch(() => {});

/** Whether the app brought the window back to this server a moment after it left (electron/just-left.mjs). Its first question only. */
export const cameRightBack = async (): Promise<boolean> => (await bridge()?.cameBack?.().catch(() => false)) === true;

/** The build this page runs. */
const runningBuild = () => document.querySelector<HTMLMetaElement>('meta[name="seira-app-files"]')?.content || null;

const TYPES: Record<string, string> = { js: "text/javascript", css: "text/css" };
const sha256 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function readList(value: unknown): FileList | null {
  const { build, page, files } = Object(value) as { build?: unknown; page?: unknown; files?: unknown };
  const isDigest = (text: unknown): text is string => typeof text === "string" && /^[0-9a-f]{64}$/.test(text);
  const isFile = (path: unknown): path is string => typeof path === "string" && FILE.test(path);
  return isDigest(build) && isDigest(page) && Array.isArray(files) && files.length > 0 && files.length <= FILES_MAX && files.every(isFile) ? { build, page, files } : null;
}

/** The server's list; null when this server has none (an older version), undefined when it gave no answer. */
async function serverList(): Promise<FileList | null | undefined> {
  try {
    const response = await fetch(LIST, { cache: "no-store", signal: AbortSignal.timeout(LIST_WITHIN_MS) });
    if (response.status >= 500) return undefined;
    return response.ok && !isHtml(response) ? readList(await response.json().catch(() => null)) : null;
  } catch {
    return undefined;
  }
}

/** One file from the server itself: never what a redirect led to, and never the page that a server sends for a file it lacks. */
async function fetched(path: string): Promise<Response> {
  const response = await fetch(path, { redirect: "error", ...(path === PAGE ? { cache: "no-store" as const } : {}) });
  const type = TYPES[path.slice(path.lastIndexOf(".") + 1)];
  if (response.status !== 200 || isHtml(response) !== (path === PAGE) || (type && !response.headers.get("content-type")?.startsWith(type))) throw new Error(`app files: ${path} can't be kept`);
  return response;
}

async function copyFiles(list: FileList): Promise<void> {
  const name = KEPT + list.build, files = await caches.open(name);
  // A page that is not the list's any more was changed on this device: everything is fetched again. The list goes first, and
  // the files of the list are replaced, not deleted: another window may be doing the same and finish in between.
  if (await files.match(LIST) && await files.match(PAGE).then((page) => page?.text()).then((text) => sha256(text ?? "")) !== list.page) await files.delete(LIST);
  if (!(await files.match(LIST))) {
    // This page's own language and fonts are not in the list.
    const loaded = runningBuild() === list.build ? performance.getEntriesByType("resource").map((entry) => new URL(entry.name))
      .filter((url) => url.origin === location.origin && !url.search && FILE.test(url.pathname)).map((url) => url.pathname) : [];
    const wanted = new Set([PAGE, ...list.files, ...loaded]), waiting = [...wanted].filter((path) => path !== PAGE);
    for (const request of await files.keys()) if (!wanted.has(new URL(request.url).pathname)) await files.delete(request);
    const next = async () => {
      for (let path = waiting.pop(); path !== undefined && !ended; path = waiting.pop()) await files.put(path, await fetched(path));
    };
    await Promise.all(Array.from({ length: AT_ONCE }, next));
    const page = await fetched(PAGE);
    if (await sha256(await page.clone().text()) !== list.page) throw new Error("app files: this is not the page of the list");
    await files.put(PAGE, page);
    if (ended) return;
    await files.put(LIST, new Response(JSON.stringify(list), { headers: { "content-type": "application/json" } }));
  }
  for (const other of await keptNames()) if (other !== name) await caches.delete(other);
}

/** These files open nothing here (there is no saved copy). When the page does not load without them,
 * the app asks the person what to do; that needs it not to be told. A page that something else sends does load (`loads`), so
 * the app is told, and looks at the server before it opens it again. */
export async function letGoOfAppFiles(loads: boolean): Promise<void> {
  ended = true;
  await removeFiles(loads).catch(() => {});
}

async function removeFiles(tell = true): Promise<void> {
  if (!here()) return;
  if (tell) void say(false);
  // The worker goes first: without it, files that can't be removed open nothing.
  try {
    await (await navigator.serviceWorker.getRegistration(PAGE))?.unregister();
  } finally {
    await Promise.all((await keptNames()).map((name) => caches.delete(name)));
  }
}

/** This page keeps nothing more from here on. */
export function stopAppFiles(): void { ended = true; }

/** The saved copy goes, and the kept files with it. */
export async function dropAppFiles(): Promise<void> {
  ended = true;
  await removeFiles().catch(() => {});
}

/** Loads the page again for `build`, once: a server that keeps sending another page must not keep it loading. */
function loadBuild(build: string, reload: () => void): void {
  try {
    if (sessionStorage.getItem(LOADED_FOR) === build) return;
    sessionStorage.setItem(LOADED_FOR, build);
  } catch { return; }
  reload();
}

/** After the server said who is signed in: keeps its app files, and loads the page again if it runs another build than the
 * server has. `copyKept` settles when this device has a saved copy; only then may the app open this server without asking. */
export async function keepAppFiles(copyKept: Promise<void>, reload: () => void = () => location.reload()): Promise<void> {
  if (ended || !here() || !bridge()) return;
  try {
    if (!(await appFilesAllowed())) return;
    const list = await serverList(), running = runningBuild();
    if (ended || list === undefined || !running) return;
    if (!list) {
      if ((await keptNames().catch(() => null))?.length === 0) return;
      await removeFiles().catch(() => {});
      if (!(await (await fetched(PAGE)).text()).includes(running)) loadBuild("none", reload);
      return;
    }
    try {
      await copyFiles(list);
    } catch (error) {
      // Without the new files, a slow server would keep getting the old ones.
      await removeFiles().catch(() => {});
      if (running === list.build) throw error;
    }
    if (ended) return await removeFiles();
    if (running !== list.build) return loadBuild(list.build, reload);
    await navigator.serviceWorker.register(WORKER, { scope: PAGE, updateViaCache: "none" });
    await navigator.serviceWorker.ready;
    await copyKept;
    if (ended) return await removeFiles();
    await say(true);
  } catch {
    if (ended) await removeFiles().catch(() => {});
  }
}
