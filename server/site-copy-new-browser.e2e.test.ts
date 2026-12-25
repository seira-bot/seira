// A made-up sign-in, from the desktop app's own code to a real server whose bots use the new browser. The server starts a
// pretend Chrome, and also a real one where the driver's suites have one (SEIRA_CDP_CHROME, SEIRA_CDP_E2E=1).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error the desktop app\'s module has no types
import { CONSENT_AFTER_MS, createSiteCopyFlow } from "../electron/site-copy-flow.mjs";
// @ts-expect-error the desktop app\'s module has no types
import { createSiteCopy } from "../electron/site-copy-sender.mjs";
// @ts-expect-error the desktop app\'s module has no types
import { readCopyServer } from "../electron/site-copy-server.mjs";
// @ts-expect-error the desktop app\'s module has no types
import { computer, SECRETS, VALUE, WORKER } from "../electron/site-copy.test.fixture.mjs";
import { verificationServerEnvironment } from "../scripts/control-seira.ts";
import { CHROME } from "./browser/cdp/testing/real-chrome.ts";
import { installFakeChrome } from "./browser/testing/fake-chrome-program.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOST = "seira.example.test";
const SITE = "shop.example.com";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

async function startServer(chrome: string | null) {
  // Short, because Chrome makes a socket below it and Linux allows a socket's path 107 bytes.
  const home = mkdtempSync(join(tmpdir(), "copy-"));
  cleanup.push(() => removeTempDir(home));
  mkdirSync(join(home, "tmp"));
  const fake = chrome === null ? installFakeChrome(home) : null;
  writeFileSync(join(home, "config.json"), JSON.stringify({
    features: { browser: true }, browserEngine: { engine: "chrome" },
    instances: { claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } } },
  }));
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`, printed: string[] = [];
  const child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...verificationServerEnvironment({}, home, port), SEIRA_BOT_BOX: "0", SEIRA_CHROME_PATH: chrome ?? fake!.path, ...(process.env.SEIRA_BROWSER_SANDBOX ? { SEIRA_BROWSER_SANDBOX: process.env.SEIRA_BROWSER_SANDBOX } : {}) },
  });
  cleanup.push(() => waitForExit(child, { signal: "SIGTERM" }));
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { printed.push(String(chunk)); });
  await expect.poll(async () => {
    if (child.exitCode !== null) throw new Error(`server exited during boot:\n${printed.join("")}`);
    return fetch(`${base}/api/health`).then(({ ok }) => ok, () => false);
  }, { timeout: 30_000, interval: 50 }).toBe(true);
  const here = async (method: string, path: string, body?: unknown) => {
    const answer = await fetch(`${base}${path}`, { method, headers: { origin: base, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await answer.text();
    expect(answer.status, `${method} ${path} ${text}`).toBeLessThan(300);
    return JSON.parse(text);
  };
  return { port, printed, here, cookieFile: fake?.cookieFile ?? null };
}

/** The desktop app's fetch, signed in to the server by its https address, as a proxy that ends TLS passes it on. */
async function signIn(port: number, code: string) {
  let cookie = "";
  const asked: string[] = [];
  const away = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => new Promise<Response>((resolve, reject) => {
    const { origin, pathname, search } = new URL(url);
    expect(origin).toBe(`https://${HOST}`);
    asked.push(pathname);
    const sent = request({ host: "127.0.0.1", port, path: `${pathname}${search}`, method: init.method, headers: { ...init.headers, host: HOST, "x-forwarded-proto": "https", ...(cookie ? { cookie } : {}) } }, (res) => {
      cookie ||= (res.headers["set-cookie"] ?? []).map((line) => line.split(";", 1)[0]!).filter((pair) => !pair.endsWith("=")).join("; ");
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
      res.on("error", reject);
    });
    sent.on("error", reject);
    sent.end(init.body);
  });
  const paired = await away(`https://${HOST}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json", origin: `https://${HOST}` }, body: JSON.stringify({ code, label: "Computer", cookie: true }) });
  expect(paired.status).toBe(200);
  return { away: away as unknown as typeof fetch, asked };
}

describe.runIf(process.platform === "linux")("copying a sign-in to a server with the new browser", () => {
  it.each([["a pretend Chrome", null], ...(CHROME ? [["a real Chrome", CHROME] as [string, string]] : [])])("puts it in the bot's browser, on %s", async (_name, chrome) => {
    const { port, printed, here, cookieFile } = await startServer(chrome);
    const { id } = (await here("POST", "/api/bots", { name: "Pepper" })).bot;
    expect((await here("GET", "/api/config")).browserEngine).toMatchObject({ engine: "chrome", kind: "engine" });
    const { away, asked } = await signIn(port, (await here("POST", "/api/auth/pairing", { scopes: ["admin", "client"] })).code);

    const pc = computer(cleanup), saved = { id: "vps", name: "Office", origin: `https://${HOST}` };
    const copies = createSiteCopy({ servers: () => [saved], fetch: away, fork: pc.fork, entry: WORKER, lenient: () => false, platform: "linux", store: false });
    const states: any[] = [], state = () => states.at(-1);
    let clock = 0;
    const flow = createSiteCopyFlow({ server: () => saved, open: () => copies.open("vps"), read: (origin: string) => readCopyServer(origin, away), show: (next: unknown) => states.push(next), now: () => clock });
    await flow.begin();
    expect(state()).toMatchObject({ step: "choose" });
    await flow.act({ do: "choose", profile: state().profiles[0].id, bot: id });
    await flow.act({ do: "sites", sites: [SITE] });
    expect(state()).toMatchObject({ step: "consent" });
    clock += CONSENT_AFTER_MS;
    await flow.act({ do: "copy" });
    expect(state(), printed.join("")).toMatchObject({ step: "done", result: { ok: true, sites: 1, cookies: 1, skipped: 0 } });
    expect(asked.slice(-2)).toEqual(["/api/browser-sites/copy/ticket", "/api/browser-sites/copy"]);

    expect(await here("GET", `/api/browser-sites?bot=${id}`)).toEqual({ running: false, sites: [{ site: SITE, cookies: 1, storage: 0 }] });
    if (cookieFile) expect(JSON.parse(readFileSync(cookieFile, "utf8"))).toEqual([expect.objectContaining({ value: VALUE, domain: `.${SITE}` })]);
    for (const secret of [...SECRETS, SITE]) expect(printed.join("\n")).not.toContain(secret);
  }, hostTimeout(180_000));
});
