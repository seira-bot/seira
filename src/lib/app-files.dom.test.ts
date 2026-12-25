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
      return { match: async (path: string) => (files.has(path) ? new Response(files.get(path)) : undefined), keys: async () => [...files.keys()], delete: async (path: string) => files.delete(path), put: async (path: string, response: Response) => { if (full) throw new DOMException("", "QuotaExceededError"); files.set(path, await response.text()); } };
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
