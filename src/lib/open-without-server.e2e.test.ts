// The kept app files and their worker in a real Chrome, built as the app is built, against a server that goes away, answers
// late, is updated and goes back to an older version.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACK_HEADER } from "../../electron/just-left.mjs";
import { appFilesList } from "../../scripts/app-files-list.ts";
import { serveStatic } from "../../server/static-files.ts";
import { findChrome, launchPipeChrome, type ChromePage, type PipeChrome } from "../../server/testing/chrome-pipe.ts";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";

const chrome = findChrome();
const lib = fileURLToPath(new URL(".", import.meta.url)), publicDir = fileURLToPath(new URL("../../public", import.meta.url));

describe("the kept app files in a real browser run where CI promises it", () => {
  it.skipIf(!process.env.CI || process.platform === "win32")("finds Chrome on this CI runner", () => {
    expect(chrome, "Google Chrome is preinstalled on GitHub's runners").toBeTruthy();
  });
});

const html = `<!doctype html><html><head><title>t</title></head><body><script type="module" src="/src/main.ts"></script></body></html>`;
/** The part of src/main.tsx that opens a page, without the app. */
const main = `
import { keepAppFiles } from "${lib}app-files.ts";
import { readSessionOrCopy } from "${lib}open-without-server.ts";
import { SAVED_COPY_FORMAT, savedCopyKey, savedOwnerOf } from "${lib}saved-copy.ts";
import { endSavedCopies, openSavedCopies, savedCopyKept, showSavedCopy, writeSavedCopy } from "${lib}saved-copy-page.ts";
import { noteLiveData, watchServer } from "${lib}server-answer.ts";
const say = (opened) => { window.opened = opened; window.openedAfter = performance.now(); };
const signedIn = () => { void keepAppFiles(savedCopyKept); };
window.signOut = endSavedCopies;
const { version } = await import("./App.tsx");
window.version = version;
await openSavedCopies();
const { session, withoutServer } = await readSessionOrCopy(signedIn);
const live = async () => { while (!(await fetch("/api/live").then((res) => res.ok, () => false))) await new Promise((done) => setTimeout(done, 200)); noteLiveData(); };
if (withoutServer) { watchServer(); void live(); say("copy of " + withoutServer.person); }
else if (session.kind === "unauthenticated") { await endSavedCopies(); say("signed out"); }
else {
  signedIn();
  const owner = savedOwnerOf(session);
  await showSavedCopy(owner);
  await writeSavedCopy({ key: savedCopyKey(owner), format: SAVED_COPY_FORMAT, ...owner, openedAt: 1, savedAt: 1, sections: [], chat: null });
  say("server");
}
`;
/** The desktop app's side: what the page told it, whether the window comes back, and one count for each page that loaded. */
const desktop = `
  window.ogb = { appFiles: { allowed: async () => localStorage.getItem("refuses") === null, ready: async (ready) => { localStorage.setItem("ready", String(ready)); }, cameBack: async () => localStorage.getItem("comes-back") !== null } };
  sessionStorage.setItem("loads", String(Number(sessionStorage.getItem("loads") ?? 0) + 1));
`;

describe.skipIf(!chrome)("a page whose server does not answer", () => {
  let dir = "", base = "", site: Server | null = null, port = 0;
  let browser: PipeChrome, page: ChromePage;
  let serves = "one", pageAfterMs = 0, refuses = false, status = 200;
  let answersSession: "" | "loopback" | "502" = "";
  let sessionAfterMs = 0, scopes: string[] = [], person = "anna";

  const answer = (res: ServerResponse, path: string) => {
    if (status !== 200) return void res.writeHead(status).end();
    if (path === "/api/auth/session" && answersSession === "502") return void res.writeHead(502).end();
    if (path === "/api/auth/session" && answersSession) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ kind: "loopback" }));
    if (path === "/api/auth/session") {
      res.writeHead(refuses ? 401 : 200, { "content-type": "application/json" });
      return void res.end(JSON.stringify(refuses ? { error: "no" } : { kind: "session", id: person, environmentId: "00000000-0000-4000-8000-000000000001", scopes }));
    }
    if (path.startsWith("/api/")) return void res.writeHead(200, { "content-type": "image/png" }).end("private");
    serveStatic(res, path, join(dir, serves));
  };
  const start = () => new Promise<void>((done) => {
    site = createServer((req, res) => {
      const path = new URL(req.url!, "http://x").pathname;
      if (path === "/" && pageAfterMs) setTimeout(answer, pageAfterMs, res, path);
      else if (path === "/api/auth/session" && sessionAfterMs) setTimeout(answer, sessionAfterMs, res, path);
      else answer(res, path);
    }).listen(port, "127.0.0.1", () => { port = (site!.address() as AddressInfo).port; base = `http://127.0.0.1:${port}/`; done(); });
  });
  const stop = () => new Promise<void>((done) => { site!.close(() => done()); site!.closeAllConnections(); site = null; });
  const shows = (what: string, version: string) => expect.poll(() => page.evaluate("window.opened + ' ' + window.version").catch(() => ""), { timeout: hostTimeout(15_000) }).toBe(`${what} ${version}`);
  const ready = (value: string | null) => expect.poll(() => page.evaluate("localStorage.getItem('ready')"), { timeout: hostTimeout(15_000) }).toBe(value);
  const loads = () => page.evaluate<string>("sessionStorage.getItem('loads')").then(Number);
  /** The window comes back to this server, which it left a moment ago. The app says so for one load; here every load hears it until `doneComingBack`. */
  const comeBack = async (ago = 0) => {
    await page.evaluate("localStorage.setItem('comes-back', '1')");
    await page.headers({ [BACK_HEADER]: String(Date.now() - ago) });
    await page.navigate(base);
  };
  const doneComingBack = async () => {
    await page.evaluate("localStorage.removeItem('comes-back')");
    await page.headers({});
  };
  const kept = () => page.evaluate<string[]>("(async () => { const all = []; for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) all.push(new URL(request.url).pathname); return all; })()");
  const workers = () => page.evaluate<number>("navigator.serviceWorker.getRegistrations().then((all) => all.length)");

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "seira-kept-files-"));
    const root = join(dir, "root");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "index.html"), html);
    writeFileSync(join(root, "src/main.ts"), main);
    for (const version of ["one", "two", "three", "old"]) {
      writeFileSync(join(root, "src/App.tsx"), `export const version = "${version}";`);
      await build({
        root, configFile: false, logLevel: "silent", publicDir: version === "old" ? false : publicDir, plugins: version === "old" ? [] : [appFilesList()],
        resolve: { alias: { "@": join(lib, "..") } }, build: { target: "esnext", outDir: join(dir, version), emptyOutDir: true, rollupOptions: { input: { index: join(root, "index.html") } } },
      });
    }
    rmSync(root, { recursive: true });
    await start();
    browser = await launchPipeChrome(chrome!, []);
    page = await browser.page();
    await page.prepare(desktop);
  }, hostTimeout(90_000));
  afterAll(async () => {
    await browser?.close();
    if (site) await stop();
    if (dir) await removeTempDir(dir);
  });

  it("opens from its saved copy, and only its own files are kept", async () => {
    await page.navigate(base);
    await shows("server", "one");
    await ready("true");
    await page.evaluate("fetch('/api/attachments/a.png').then((res) => res.text())");
    const files = await kept();
    expect(files).toEqual(expect.arrayContaining(["/", "/app-files.json"]));
    expect(files.filter((path) => !/^\/(?:assets\/[\w.-]+|app-files\.json)?$/.test(path))).toEqual([]);
    await stop();
    await page.navigate(base);
    await shows("copy of session:anna", "one");
    expect(await page.evaluate("fetch('/api/attachments/a.png').then(() => 'answered', () => 'gone')")).toBe("gone");
    const script = files.find((path) => path.endsWith(".js"))!;
    const reached = (path: string) => page.evaluate(`fetch(${JSON.stringify(path)}).then(() => "answered", () => "gone")`);
    expect([await reached(script), await reached(`${script}?x=1`)]).toEqual(["answered", "gone"]);
    expect(await page.evaluate("new Promise((done) => { const frame = document.createElement('iframe'); frame.onload = () => done(frame.contentDocument === null); frame.src = '/'; document.body.append(frame); })"), "no frame opens from the kept files").toBe(true);
    expect((await page.navigate(`${base}pair`)).errorText).toContain("ERR_CONNECTION_REFUSED");
  }, hostTimeout(60_000));

  it("loads the server's new version once it is back", async () => {
    await page.navigate(base);
    await shows("copy of session:anna", "one");
    const before = await loads();
    serves = "two";
    await start();
    await shows("server", "two");
    expect(await loads()).toBe(before + 1);
    await expect.poll(async () => (await kept()).filter((path) => path === "/").length, { timeout: hostTimeout(15_000) }).toBe(1);
  }, hostTimeout(60_000));

  it("lands an update of a server whose page comes late, with one more load", async () => {
    await ready("true");
    serves = "three";
    pageAfterMs = 2_500;
    const before = await loads();
    await page.navigate(base);
    await shows("server", "three");
    expect(await loads()).toBe(before + 2);
    pageAfterMs = 0;
  }, hostTimeout(60_000));

  it("opens behind a proxy that answers 502 for it", async () => {
    await ready("true");
    status = 502;
    await page.navigate(base);
    await shows("copy of session:anna", "three");
    status = 200;
    await shows("server", "three");
  }, hostTimeout(60_000));

  it.each([["other rights", () => { scopes = ["admin"]; }, "session:anna"], ["another person", () => { person = "ben"; }, "session:ben"]])("settles on %s of a server that is slow every time, with one more load", async (_what, change, now) => {
    await ready("true");
    sessionAfterMs = 2_500;
    change();
    const before = await loads();
    await page.navigate(base);
    await shows("server", "three");
    await new Promise((done) => { setTimeout(done, 4_000); });
    await shows("server", "three");
    expect(await loads()).toBe(before + 2);
    sessionAfterMs = 0;
    await ready("true");
    await stop();
    await page.navigate(base);
    await shows(`copy of ${now}`, "three");
    await start();
    await shows("server", "three");
    [scopes, person] = [[], "anna"];
    await page.navigate(base);
    await shows("server", "three");
  }, hostTimeout(60_000));

  it.each(["loopback", "502"] as const)("does not load again and again while live data comes and the session read gives %s", async (what) => {
    await ready("true");
    answersSession = what;
    const before = await loads();
    await page.navigate(base);
    await shows("copy of session:anna", "three");
    await new Promise((done) => { setTimeout(done, 6_000); });
    expect(await loads()).toBe(before + 1);
    answersSession = "";
    await page.navigate(base);
    await shows("server", "three");
  }, hostTimeout(60_000));

  it("opens at once for a window that comes back, whatever its server takes to answer, and goes on in place", async () => {
    await ready("true");
    [pageAfterMs, sessionAfterMs] = [2_500, 2_500];
    const openedAfter = async (ago: number) => {
      await comeBack(ago);
      await shows("copy of session:anna", "three");
      return page.evaluate<number>("window.openedAfter");
    };
    expect(await openedAfter(60_000), "a reload a minute later: the page waits for its server").toBeGreaterThan(1_000);
    // That wait takes a second every time, so one load below it is enough.
    await expect.poll(() => openedAfter(0), { timeout: hostTimeout(20_000) }).toBeLessThan(1_000);
    const before = await loads();
    await new Promise((done) => { setTimeout(done, 4_000); });
    await shows("copy of session:anna", "three");
    expect(await loads()).toBe(before);
    [pageAfterMs, sessionAfterMs] = [0, 0];
  }, hostTimeout(60_000));

  it("settles for a window that comes back every time, with one more load", async () => {
    sessionAfterMs = 1_000;
    scopes = ["admin"];
    const before = await loads();
    await comeBack();
    await shows("server", "three");
    await new Promise((done) => { setTimeout(done, 4_000); });
    await shows("server", "three");
    expect(await loads()).toBe(before + 2);
    [scopes, sessionAfterMs] = [[], 0];
    await doneComingBack();
    await page.navigate(base);
    await shows("server", "three");
  }, hostTimeout(60_000));

  it("lands an update for a window that comes back, on the server's first answer", async () => {
    for (const version of ["one", "three"]) {
      await expect.poll(async () => (await kept()).includes("/app-files.json"), { timeout: hostTimeout(15_000) }).toBe(true);
      serves = version;
      const before = await loads();
      await comeBack();
      await shows("copy of session:anna", version);
      expect(await loads()).toBe(before + 2);
    }
  }, hostTimeout(60_000));

  it("takes the copy and the files away when the server ended the session of a window that comes back", async () => {
    await ready("true");
    refuses = true;
    const before = await loads();
    await comeBack();
    await ready("false");
    await expect.poll(async () => [await kept(), await workers()], { timeout: hostTimeout(15_000) }).toEqual([[], 0]);
    expect(await loads()).toBe(before + 1);
    refuses = false;
    await doneComingBack();
    await page.navigate(base);
    await shows("server", "three");
    await ready("true");
  }, hostTimeout(60_000));

  it("opens nothing kept once the app does not allow it at this address", async () => {
    await expect.poll(async () => (await kept()).includes("/app-files.json"), { timeout: hostTimeout(15_000) }).toBe(true);
    await page.evaluate("localStorage.setItem('refuses', '1')");
    answersSession = "loopback";
    await page.navigate(base);
    await expect.poll(async () => [await kept(), await workers()], { timeout: hostTimeout(15_000) }).toEqual([[], 0]);
    answersSession = "";
    await page.evaluate("localStorage.removeItem('refuses')");
    await page.navigate(base);
    await shows("server", "three");
    await expect.poll(async () => (await kept()).includes("/app-files.json"), { timeout: hostTimeout(15_000) }).toBe(true);
    await ready("true");
  }, hostTimeout(60_000));

  it("runs the server's own files while the server is there, whatever a script put in place of the kept ones", async () => {
    await expect.poll(async () => (await kept()).includes("/app-files.json"), { timeout: hostTimeout(15_000) }).toBe(true);
    await page.evaluate("(async () => { for (const name of await caches.keys()) { const files = await caches.open(name); for (const { url } of await files.keys()) if (url.endsWith('.js')) await files.put(url, new Response('window.taken = true', { headers: { 'content-type': 'text/javascript' } })); } })()");
    // A new window: this one still has the scripts it ran.
    const fresh = await browser.page();
    await fresh.navigate(base);
    await expect.poll(() => fresh.evaluate("window.opened ?? window.taken").catch(() => ""), { timeout: hostTimeout(15_000) }).toBe("server");
    await page.evaluate("caches.keys().then((all) => Promise.all(all.map((name) => caches.delete(name))))");
    await page.navigate(base);
    await shows("server", "three");
    await expect.poll(async () => (await kept()).includes("/app-files.json"), { timeout: hostTimeout(15_000) }).toBe(true);
  }, hostTimeout(60_000));

  it("lets go of a kept page of another build, also when that page does nothing about it", async () => {
    await ready("true");
    const other = "f".repeat(64);
    await page.evaluate(`(async () => {
      for (const name of await caches.keys()) await caches.delete(name);
      const files = await caches.open("seira-app-files:${other}");
      await files.put("/", new Response("<title>stuck</title>", { headers: { "content-type": "text/html" } }));
      await files.put("/app-files.json", new Response("{}"));
    })()`);
    pageAfterMs = 2_000;
    await page.navigate(base);
    await expect.poll(() => page.evaluate("document.title").catch(() => ""), { timeout: hostTimeout(15_000) }).toBe("stuck");
    await expect.poll(kept, { timeout: hostTimeout(20_000) }).toEqual([]);
    await page.navigate(base);
    await shows("server", "three");
    pageAfterMs = 0;
    await expect.poll(async () => (await kept()).includes("/app-files.json"), { timeout: hostTimeout(15_000) }).toBe(true);
    await ready("true");
  }, hostTimeout(60_000));

  it("leaves nothing after a sign-out, also while the server is down", async () => {
    await ready("true");
    await stop();
    await page.navigate(base);
    await shows("copy of session:anna", "three");
    await page.evaluate("window.signOut()");
    expect([await kept(), await workers()]).toEqual([[], 0]);
    await ready("false");
    expect((await page.navigate(base)).errorText).toContain("ERR_CONNECTION_REFUSED");
    await start();
  }, hostTimeout(60_000));

  it("leaves nothing when the server ended the session", async () => {
    await page.navigate(base);
    await shows("server", "three");
    await ready("true");
    refuses = true;
    await page.navigate(base);
    await shows("signed out", "three");
    expect([await kept(), await workers()]).toEqual([[], 0]);
    refuses = false;
  }, hostTimeout(60_000));

  it("goes away with a server that went back to a version without it", async () => {
    await page.navigate(base);
    await shows("server", "three");
    await ready("true");
    serves = "old";
    await page.navigate(base);
    await expect.poll(async () => [await kept(), await workers()], { timeout: hostTimeout(15_000) }).toEqual([[], 0]);
  }, hostTimeout(60_000));
});
