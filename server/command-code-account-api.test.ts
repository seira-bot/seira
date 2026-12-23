// Real server and provider registry; only synthetic keys and a fake ACP agent.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { verificationServerEnvironment } from "../scripts/control-seira.ts";
import { detectBox } from "./bot-box/detect.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_CLI = join(ROOT, "server/testing/fake-acp-cli.ts");
const PATH = "/api/instances/command-code-accounts";
const detection = detectBox({ env: { ...process.env, SEIRA_BOT_BOX: "1" } });
const bwrap = detection.box === "bwrap" ? detection.tools?.bwrap : undefined;
let child: ChildProcess | undefined;
let home: string, base: string;

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000) });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
async function launch(box: "0" | "1") {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const log = openSync(join(home, "server.log"), "a", 0o600);
  const env: NodeJS.ProcessEnv = { ...verificationServerEnvironment({}, home, port), SEIRA_BOT_BOX: box };
  if (box === "1") {
    mkdirSync(join(home, "bin"));
    symlinkSync(bwrap!, join(home, "bin", "bwrap"));
    env.PATH = [env.PATH, join(home, "bin")].join(delimiter);
  }
  try {
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], {
      cwd: ROOT, env, stdio: ["ignore", log, log],
    });
  } finally { closeSync(log); }
  await vi.waitFor(async () => {
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
    expect((await health.json() as { pid: number }).pid).toBe(child!.pid);
  }, { timeout: 20_000, interval: 100 });
}
const folder = (id: string) => join(home, "providers", "command-code", createHash("sha256").update(id).digest("hex"));
const row = (body: Record<string, any>, id: string) => body.instances.find((entry: any) => entry.instanceId === id);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "seira-command-code-api-"));
  mkdirSync(join(home, "tmp"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ instances: {
    fixture: { driver: "claudeAgent", config: { cli: join(ROOT, "server/testing/fake-claude-cli.ts") } },
    commandCode: { driver: "commandCodeAgent", config: { cli: FAKE_CLI }, environment: { COMMAND_CODE_API_KEY: "synthetic-do-not-copy" } },
  } }));
});
afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await removeTempDir(home);
});

it("adds no account where bots run outside the box", async () => {
  await launch("0");
  expect((await api("GET", "/api/config")).body).not.toHaveProperty("botsBoxed");
  const saved = readFileSync(join(home, "config.json"), "utf8");
  for (const body of [{}, { displayName: " " }, { displayName: "x".repeat(81) }, { displayName: "Work", environment: { KEY: "no" } }]) {
    expect((await api("POST", PATH, body)).status).toBe(400);
  }
  expect((await api("POST", PATH, {}, { "content-type": "text/plain" })).status).toBe(415);
  const pairing = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
  const paired = await api("POST", "/api/auth/pair", { code: pairing.body.code, label: "Non-admin fixture" });
  expect((await api("POST", PATH, { displayName: "Work" }, { authorization: `Bearer ${paired.body.token}` })).status).toBe(403);
  const refused = await api("POST", PATH, { displayName: "Work" });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain("protected box");
  expect((await api("DELETE", "/api/instances/commandCode")).status).toBe(400);
  expect((await api("PATCH", "/api/instances/commandCode", { displayName: "Mine" })).status).toBe(400);
  expect(readFileSync(join(home, "config.json"), "utf8")).toBe(saved);
}, 60_000);

it.skipIf(!bwrap)("adds accounts that sign in, rename, sign out and go one by one", async () => {
  await launch("1");
  expect((await api("GET", "/api/config")).body.botsBoxed).toBe(true);
  const ids: string[] = [];
  for (const _ of [1, 2]) {
    const created = await api("POST", PATH, { displayName: " Work " });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    ids.push(created.body.instanceId);
    expect(row(created.body, created.body.instanceId)).toMatchObject({ displayName: "Work", driverKind: "commandCodeAgent", cli: FAKE_CLI,
      snapshot: { authenticated: false }, authentication: { method: "paste-code", signOut: true } });
  }
  const [one, two] = ids as [string, string];
  expect(one).not.toBe(two);
  for (const [id, key] of [[one, "synthetic-key-one"], [two, "synthetic-key-two"]] as const) {
    const started = await api("POST", `/api/instances/${id}/auth/start`, {});
    expect(started.body.auth).toMatchObject({ phase: "waiting", authorizationUrl: expect.stringMatching(/^https:\/\/commandcode\.ai\//) });
    expect((await api("POST", `/api/instances/${id}/auth/complete`, { flowId: started.body.auth.flowId, code: "no" })).status).toBe(400);
    expect(await api("POST", `/api/instances/${id}/auth/complete`, { flowId: started.body.auth.flowId, code: key })).toEqual({ status: 200, body: { ok: true } });
  }
  const signedIn = async () => { const list = await api("GET", "/api/instances"); return ids.map((id) => row(list.body, id)?.snapshot.authenticated); };
  await vi.waitFor(async () => expect(await signedIn()).toEqual([true, true]), { timeout: 15_000, interval: 250 });
  const all = JSON.stringify((await api("GET", "/api/instances")).body) + readFileSync(join(home, "config.json"), "utf8").replace("synthetic-do-not-copy", "") + readFileSync(join(home, "server.log"), "utf8");
  expect(all).not.toMatch(/synthetic-key|synthetic-do-not-copy/);

  const renamed = await api("PATCH", `/api/instances/${two}`, { displayName: "Client" });
  expect(row(renamed.body, two)).toMatchObject({ displayName: "Client" });
  expect((await api("POST", `/api/instances/${one}/auth/sign-out`, {})).status).toBe(200);
  await vi.waitFor(async () => expect(await signedIn(), "a rename keeps the sign-in, and one account's sign-out leaves the other").toEqual([false, true]), { timeout: 15_000, interval: 250 });
  expect(readFileSync(join(folder(one), "account.json"), "utf8")).not.toContain("synthetic");

  const removed = await api("DELETE", `/api/instances/${two}`);
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  expect(row(removed.body, two)).toBeUndefined();
  expect([existsSync(folder(two)), existsSync(folder(one))]).toEqual([false, true]);
}, 60_000);
