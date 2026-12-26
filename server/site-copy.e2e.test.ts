// The real server's own wiring of a site copy: a made-up engine that runs no browser keeps an import waiting while the test
// changes what the write depends on. Made-up sign-ins only.
import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { verificationServerEnvironment } from "../scripts/control-seira.ts";
import { siteCopyAAD, SITE_COPY_INFO } from "../shared/site-copy-envelope.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOST = "seira.example.test";
const COPY = "/api/browser-sites/copy";
const VALUE = "synthetic-cookie-value-77ab";
const SITES = ["shop.test"];

let child: ChildProcess | undefined;
let home = "";
afterEach(async () => {
  if (home) rmSync(join(home, "hold"), { force: true });
  await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it.skipIf(process.platform === "win32")("writes by the server's own bots, box and sessions as they are at the write", async () => {
  home = mkdtempSync(join(tmpdir(), "seira-site-copy-e2e-"));
  mkdirSync(join(home, "tmp"));
  const hold = join(home, "hold"), waiting = join(home, "waiting"), engine = join(home, "agent-browser");
  writeFileSync(engine, `#!/bin/sh\nwhile [ -e '${hold}' ]; do : > '${waiting}'; sleep 0.05; done\necho '{"success":true,"data":{"sessions":[]}}'\n`, { mode: 0o755 });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    features: { browser: true }, browserEngine: { engine: "agent-browser" }, browserProfiles: [{ id: "work", name: "Work", partitionId: "p-work" }],
    instances: { claude: { driver: "claudeAgent", displayName: "Fixture", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } } },
  }));
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`, printed: string[] = [];
  child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
    cwd: ROOT, env: { ...verificationServerEnvironment({}, home, port), SEIRA_BOT_BOX: "0", SEIRA_AGENT_BROWSER_PATH: engine }, stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { printed.push(String(chunk)); });
  await expect.poll(async () => {
    if (child!.exitCode !== null) throw new Error(`server exited during boot:\n${printed.join("")}`);
    return fetch(`${base}/api/health`).then(({ ok }) => ok, () => false);
  }, { timeout: 30_000, interval: 50 }).toBe(true);

  const call = (method: string, path: string, body: unknown, headers: Record<string, string>) => new Promise<{ status: number; text: string; body: any; cookies: string[] }>((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, method, path, headers: { "content-type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => { const text = Buffer.concat(chunks).toString("utf8"); resolve({ status: res.statusCode ?? 0, text, body: JSON.parse(text), cookies: (res.headers["set-cookie"] ?? []).map((line) => line.split(";", 1)[0]!) }); });
    });
    sent.on("error", reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const here = async (method: string, path: string, body?: unknown) => {
    const answer = await call(method, path, body, { host: `127.0.0.1:${port}`, origin: base });
    expect(answer.status, `${method} ${path} ${answer.text}`).toBeLessThan(300);
    return answer.body;
  };
  const bots: string[] = [];
  for (const name of ["Pepper", "Scout", "Iris"]) bots.push((await here("POST", "/api/bots", { name })).bot.id);
  const [pepper, scout, iris] = bots as [string, string, string];
  for (const id of [pepper, scout]) await here("PATCH", `/api/bots/${id}`, { browserProfile: "work" });
  const { code } = await here("POST", "/api/auth/pairing", { scopes: ["admin"] });
  let cookie = "";
  /** The owner's app, as a proxy that ends TLS passes it on. */
  const away = (path: string, body: unknown) => call("POST", path, body, { host: HOST, "x-forwarded-proto": "https", origin: `https://${HOST}`, ...(cookie ? { cookie } : {}) });
  const signedIn = await away("/api/auth/pair", { code, label: "Computer", cookie: true });
  expect(signedIn.status, signedIn.text).toBe(200);
  cookie = signedIn.cookies.filter((pair) => !pair.endsWith("=")).join("; ");
  const ask = (seen: { bots: string[]; boxed: boolean }) => away(`${COPY}/ticket`, { bot: pepper, sites: SITES, seen });
  const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
  const sealed = async (seen: string[]) => {
    const { status, text, body } = await ask({ bots: seen, boxed: false });
    expect(status, text).toBe(200);
    const { enc, ct } = await suite.seal(
      { recipientPublicKey: await suite.kem.deserializePublicKey(Buffer.from(body.publicKey, "base64url")), info: new TextEncoder().encode(SITE_COPY_INFO) },
      new TextEncoder().encode(JSON.stringify({ cookies: [{ name: "sid", value: VALUE, domain: ".shop.test", path: "/", expires: -1, httpOnly: true, secure: true }] })),
      siteCopyAAD({ ticket: body.ticket, session: body.session, target: { bot: pepper }, origin: `https://${HOST}`, sites: SITES }),
    );
    return { bot: pepper, ticket: body.ticket, encapsulatedKey: Buffer.from(enc).toString("base64url"), ciphertext: Buffer.from(ct).toString("base64url") };
  };
  /** Sends the sign-ins, and changes something while the import waits for the engine. */
  const during = async (body: unknown, change: () => Promise<unknown>) => {
    rmSync(waiting, { force: true });
    writeFileSync(hold, "");
    const copying = away(COPY, body);
    await expect.poll(() => existsSync(waiting), { timeout: 10_000, interval: 20 }).toBe(true);
    await change();
    rmSync(hold);
    return copying;
  };
  // The browser's own folder alone: other parts of the server make and remove temporary folders under home meanwhile.
  const states = join(home, ".agent-browser");
  const saved = () => readdirSync(states, { recursive: true }).map(String).filter((path) => path.endsWith(".json.enc")).map((path) => readFileSync(join(states, path)).toString("base64"));

  expect(await ask({ bots: [pepper, scout], boxed: true }), "no box here").toMatchObject({ status: 409, body: { changed: ["box"] } });
  expect(await ask({ bots: [pepper], boxed: false })).toMatchObject({ status: 409, body: { changed: ["bots"] } });

  const copied = await during(await sealed([pepper, scout]), async () => {});
  expect(copied).toMatchObject({ status: 200, body: { imported: { sites: 1, cookies: 1 }, skipped: 0 } });
  const written = saved();
  expect(written, "each write makes new bytes").toHaveLength(1);

  const joined = await during(await sealed([pepper, scout]), () => here("PATCH", `/api/bots/${iris}`, { browserProfile: "work" }));
  expect(joined).toMatchObject({ status: 409, body: { code: "copy_changed", changed: ["bots"] } });

  const all = [pepper, scout, iris], late = await sealed(all), left = await sealed(all);
  const signedOut = await during(left, async () => {
    const own = await here("GET", "/api/auth/sessions");
    for (const { id } of own.sessions) await here("DELETE", `/api/auth/sessions/${id}`);
  });
  expect(signedOut).toMatchObject({ status: 403, body: { error: expect.stringContaining("nothing was copied") } });
  expect((await away(COPY, late)).status).toBe(401);
  expect(saved()).toEqual(written);
  expect([copied.text, joined.text, signedOut.text, ...printed].join("\n")).not.toMatch(/synthetic-cookie|shop\.test/);
}, 90_000);
