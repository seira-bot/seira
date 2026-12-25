// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const NEW = "b".repeat(64), OLD = "a".repeat(64);
const PAGE = `<html><meta name="seira-app-files" content="${NEW}" /></html>`;
const FILES = ["/assets/index-1.js", "/assets/styles-1.css"];

let lib: typeof import("./app-files");
let store: Map<string, Map<string, string>>, answers: Record<string, () => Response>, said: boolean[], asked: string[];
let asks: Array<RequestInit | undefined>;
let allowed: boolean, registered: number, unregistered: number, reloads: number, full: boolean;
const typed = (body: string, type: string, status = 200) => () => new Response(body, { status, headers: { "content-type": type } });
const runs = (build: string) => { document.head.innerHTML = `<meta name="seira-app-files" content="${build}">`; };
const paths = () => [...store.values()].flatMap((files) => [...files.keys()]).sort();
const keep = (copyKept = Promise.resolve()) => lib.keepAppFiles(copyKept, () => { reloads += 1; });
/** What an earlier page kept of another build. */
const keptBefore = () => store.set(`seira-app-files:${OLD}`, new Map([["/", "old"], ["/assets/index-0.js", "old"], ["/app-files.json", "{}"]]));

beforeEach(async () => {
  store = new Map(); said = []; asked = []; asks = []; allowed = true; registered = 0; unregistered = 0; reloads = 0; full = false;
  answers = {
    "/": typed(PAGE, "text/html"),
    "/app-files.json": typed(JSON.stringify({ build: NEW, page: digest(PAGE), files: FILES }), "application/json"),
    "/assets/index-1.js": typed("js", "text/javascript"), "/assets/styles-1.css": typed("css", "text/css"),
  };
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => { asked.push(path); asks.push(init); if (!answers[path]) throw new TypeError("Failed to fetch"); return answers[path](); });
  vi.stubGlobal("caches", {
    keys: async () => [...store.keys()],
    delete: async (name: string) => store.delete(name),
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Map());
      const files = store.get(name)!;
      return { match: async (path: string) => (files.has(path) ? new Response(files.get(path)) : undefined), keys: async () => [...files.keys()].map((path) => ({ url: new URL(path, location.origin).href })), delete: async (path: string | { url: string }) => files.delete(typeof path === "string" ? path : new URL(path.url).pathname), put: async (path: string, response: Response) => { if (full) throw new DOMException("", "QuotaExceededError"); files.set(path, await response.text()); } };
    },
  });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {
    register: async () => { registered += 1; }, ready: Promise.resolve(), getRegistration: async () => ({ unregister: async () => { unregistered += 1; } }),
  } });
  Object.assign(window, { ogb: { appFiles: { allowed: async () => allowed, ready: async (ready: boolean) => { said.push(ready); } } } });
  sessionStorage.clear();
  runs(NEW);
  vi.resetModules();
  lib = await import("./app-files");
});
afterEach(() => {
  Reflect.deleteProperty(window, "ogb");
  Reflect.deleteProperty(navigator, "serviceWorker");
  vi.unstubAllGlobals();
});

it("keeps the page and the files of the list, and says so once there is a saved copy", async () => {
  let copied = () => {};
  const done = keep(new Promise((resolve) => { copied = resolve; }));
  await vi.waitFor(() => expect(registered).toBe(1));
  expect(said).toEqual([]);
  copied();
  await done;
  expect(paths()).toEqual(["/", "/app-files.json", ...FILES]);
  expect([said, reloads]).toEqual([[true], 0]);
  expect(asks.slice(1).map((init) => init?.redirect), "no file from where a redirect leads").toEqual(["error", "error", "error"]);
});

it("fetches everything again when the kept page is not the list's any more", async () => {
  await keep();
  store.get(`seira-app-files:${NEW}`)!.set("/", "changed").set("/assets/index-1.js", "changed");
  await keep();
  expect([...store.get(`seira-app-files:${NEW}`)!].sort().map(([, text]) => text)).toEqual([PAGE, expect.stringContaining(NEW), "js", "css"]);
});

it("removes a file that is not in the list when the kept page was changed", async () => {
  await keep();
  const files = store.get(`seira-app-files:${NEW}`)!;
  files.set("/", "changed").set("/assets/other.js", "changed");
  await keep();
  expect(paths()).toEqual(["/", "/app-files.json", ...FILES]);
});

it("removes a file that is not in the list when an earlier repair stopped after the list was deleted", async () => {
  store.set(`seira-app-files:${NEW}`, new Map([["/", "changed"], ["/assets/other.js", "changed"]]));
  await keep();
  expect(paths()).toEqual(["/", "/app-files.json", ...FILES]);
});

it("two windows that repair at once never leave the list without its files", async () => {
  await keep();
  const name = `seira-app-files:${NEW}`, listed = ["/", ...FILES];
  vi.resetModules();
  const other: typeof lib = await import("./app-files");
  const opened = caches.open.bind(caches), missing: string[] = [];
  const pause = (turns: number) => Array.from({ length: turns }).reduce<Promise<void>>((wait) => wait.then(() => new Promise((done) => { setTimeout(done, 0); })), Promise.resolve());
  const window = (lag: number) => async () => {
    const files = await opened(name), slow = <A extends unknown[], T>(work: (...args: A) => Promise<T>) => async (...args: A) => {
      await pause(lag);
      const done = await work(...args), now = store.get(name)!;
      if (now.has("/app-files.json")) missing.push(...listed.filter((path) => !now.has(path) || now.get(path) === "changed"));
      return done;
    };
    return { match: files.match.bind(files), keys: files.keys.bind(files), delete: slow(files.delete.bind(files)), put: slow(files.put.bind(files)) };
  };
  for (const [first, second] of [[0, 0], [1, 0], [0, 3], [5, 1], [1, 8]]) {
    for (const path of listed) store.get(name)!.set(path, "changed");
    let opens = 0;
    const lags = [window(first!), window(second!)];
    Object.assign(caches, { open: () => lags[opens++]!() });
    await Promise.all([keep(), other.keepAppFiles(Promise.resolve(), () => {})]);
    expect([opens, missing, paths()]).toEqual([2, [], ["/", "/app-files.json", ...FILES]]);
  }
});

it.each([["are listed", "keys"], ["are deleted", "delete"]])("removes the worker also when the caches throw as they %s", async (_when, method) => {
  keptBefore();
  Object.assign(caches, { [method]: async () => { throw new DOMException("", "UnknownError"); } });
  await lib.dropAppFiles();
  expect(unregistered).toBe(1);
});

it("removes the files also when the worker can't be removed", async () => {
  keptBefore();
  Object.assign(navigator.serviceWorker, { getRegistration: async () => { throw new DOMException("", "InvalidStateError"); } });
  await lib.dropAppFiles();
  expect(paths()).toEqual([]);
});

it.each([["the new files can't be kept", () => { full = true; }], ["the server has no list", () => { answers["/app-files.json"] = typed("<html>older</html>", "text/html"); }]])("removes the worker and leaves the old build when %s and the caches throw", async (_what, change) => {
  runs(OLD);
  change();
  Object.assign(caches, { keys: async () => { throw new DOMException("", "UnknownError"); } });
  await keep();
  expect([unregistered, reloads]).toEqual([1, 1]);
});

it("tells no answer of the app from a refusal, and keeps and removes nothing then", async () => {
  expect(await lib.appFilesAllowed()).toBe(true);
  allowed = false;
  expect(await lib.appFilesAllowed()).toBe(false);
  keptBefore();
  Object.assign(window.ogb!.appFiles!, { allowed: async () => { throw new Error("switching"); } });
  expect(await lib.appFilesAllowed()).toBeUndefined();
  await keep();
  expect([paths().length, asked, unregistered, said]).toEqual([3, [], 0, []]);
});

it("a sign-out before there is a saved copy leaves none", async () => {
  let copied = () => {};
  const done = keep(new Promise((resolve) => { copied = resolve; }));
  await vi.waitFor(() => expect(registered).toBe(1));
  lib.stopAppFiles();
  copied();
  await done;
  expect([paths(), unregistered, said]).toEqual([[], 1, [false]]);
});

it("keeps nothing where the desktop app does not allow it, and nothing in a browser", async () => {
  allowed = false;
  await keep();
  Reflect.deleteProperty(window, "ogb");
  await keep();
  expect([paths(), asked, registered]).toEqual([[], [], 0]);
});

it.each([
  ["a page that is not the list's", "/", typed("<html>Sign in to this network</html>", "text/html")],
  ["the page in place of a script", "/assets/index-1.js", typed(PAGE, "text/html")],
  ["another type in place of a style", "/assets/styles-1.css", typed("{}", "application/json")],
  ["a refusal", "/assets/index-1.js", typed("no", "text/javascript", 404)],
])("keeps nothing at all when the server answers with %s", async (_what, path, answer) => {
  answers[path] = answer;
  await keep();
  expect([paths(), registered, said, reloads]).toEqual([[], 0, [false], 0]);
});

it.each([
  ["a path of the API", ["/api/bots"]], ["a published page", ["/e/1/index.html"]], ["another address", ["//evil.example/a.js"]],
  ["a way out of the folder", ["/assets/../api/bots"]], ["no file", []],
])("takes no list with %s", async (_what, files) => {
  answers["/app-files.json"] = typed(JSON.stringify({ build: NEW, page: digest(PAGE), files }), "application/json");
  await keep();
  expect([paths(), registered, asked]).toEqual([[], 0, ["/app-files.json"]]);
});

it("moves to the server's build: the new files first, then one more load of the page", async () => {
  keptBefore();
  runs(OLD);
  await keep();
  expect([paths(), reloads]).toEqual([["/", "/app-files.json", ...FILES], 1]);
  await keep();
  expect(reloads, "a server that keeps sending the old page").toBe(1);
});

it("does not stay on the old build when the new files can't be kept", async () => {
  keptBefore();
  runs(OLD);
  full = true;
  await keep();
  expect([paths(), unregistered, said, reloads]).toEqual([[], 1, [false], 1]);
});

it("lets go of everything when the server has no list, and of nothing when it did not answer", async () => {
  keptBefore();
  runs(OLD);
  for (const silent of [undefined, typed("bad gateway", "text/plain", 502)]) {
    if (silent) answers["/app-files.json"] = silent; else delete answers["/app-files.json"];
    await keep();
    expect([paths().length, reloads]).toEqual([3, 0]);
  }
  answers["/app-files.json"] = typed("<html>older</html>", "text/html");
  await keep();
  expect([paths(), unregistered, reloads]).toEqual([[], 1, 1]);
});

it("a sign-out while the files are being copied leaves none", async () => {
  let answer = () => {};
  const slow = new Promise<void>((resolve) => { answer = resolve; });
  const fetching = globalThis.fetch;
  vi.stubGlobal("fetch", async (path: string) => { if (path === "/") await slow; return fetching(path); });
  const done = keep();
  await vi.waitFor(() => expect(paths()).toEqual(FILES));
  await lib.dropAppFiles();
  answer();
  await done;
  expect([paths(), registered, said.includes(true)]).toEqual([[], 0, false]);
});
