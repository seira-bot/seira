// A whole clone between two real servers with the fake engine. A small proxy stands between them: it can lose an answer
// that the new server gave, or let nothing through.
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../../scripts/control-seira.ts";
import { createPasskeyStore } from "../passkeys.ts";
import { RESTART_EXIT_CODE, RESTARTS_ON_ASK_ENV } from "../restart.ts";
import { SessionRegistry } from "../sessions.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { replacedByClone } from "./clean-up.ts";
import { CLONE_MOVE_FILE } from "./record.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ENV = { ...process.env, SEIRA_TEST_LINKED_LOOPBACK: "1" };
const OWNER = "owner@example.test";
const MINUTE = 60_000;
/** The fixture keeps its sign-ins in the data folder, and no backup is made of such a server. */
const HOMES = (home: string) => ({ HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"), HERMES_HOME: join(home, ".hermes") });

const undone: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const undo of undone.splice(0).reverse()) await undo(); });

type Answer = { status: number; body: any };
async function machine() {
  const fixture: VerificationServer = await launchVerificationServer(ENV);
  const { url, dataDir, logPath } = fixture.info;
  let child: ChildProcess = fixture.child;
  const home = mkdtempSync(join(tmpdir(), "seira-clone-home-"));
  undone.push(async () => { rmSync(home, { recursive: true, force: true }); });
  undone.push(async () => { await waitForExit(child, { signal: "SIGKILL" }); await fixture.close(); });
  const request = async (method: string, path: string, body?: unknown, token?: string): Promise<Answer> => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const self = {
    url, dataDir, request,
    child: () => child,
    record: () => JSON.parse(readFileSync(join(dataDir, CLONE_MOVE_FILE), "utf8")),
    stop: () => waitForExit(child, { signal: "SIGTERM" }),
    async start() {
      const env = { ...verificationServerEnvironment(ENV, dataDir, Number(new URL(url).port)), ...HOMES(home), [RESTARTS_ON_ASK_ENV]: "1" };
      const log = openSync(logPath, "a", 0o600);
      child = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
      closeSync(log);
      await expect.poll(async () => { try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; } }, { timeout: hostTimeout(30_000), interval: 100 }).toBe(true);
    },
    async code(): Promise<string> {
      const answer = await request("POST", "/api/auth/pairing", { label: "Clone", scopes: ["admin", "client"] });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body.code;
    },
    async says(text: string): Promise<number> {
      const bot = (await request("GET", "/api/bots")).body.bots[0];
      return (await request("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status;
    },
  };
  return self;
}
type Machine = Awaited<ReturnType<typeof machine>>;

/** Signs the owner in on a stopped server: with the passkey just now and an hour ago, by email, and as what is none. */
function signIns({ dataDir }: Machine) {
  createPasskeyStore({ dataDir }).add(OWNER, { id: "key", publicKey: "x", alg: -7, rpId: "example.test", signCount: 0, backupEligible: false, backedUp: false, transports: [], name: "Key", userId: "owner", createdAt: Date.now() - 48 * 60 * MINUTE, lastUsedAt: null });
  const config = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ ...config, signIn: { admins: [OWNER], members: ["member@example.test"] } }));
  let clock = Date.now() - 60 * MINUTE;
  const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: (email) => email === OWNER ? ["admin", "client"] : ["client"], now: () => clock });
  const admin = { email: OWNER, userId: "owner", scopes: ["admin" as const, "client" as const] };
  const old = registry.issue({ ...admin, label: "old", passkeyId: "key" }).token;
  clock = Date.now();
  const pairing = registry.openPairing({ scopes: ["admin", "client"], label: "phone", device: "phone" });
  const phone = registry.exchange({ code: pairing.code, label: "phone", source: "203.0.113.9" });
  const token = registry.exchange({ code: registry.openPairing({ scopes: ["admin", "client"], label: "script", tokenTtlMs: 60 * MINUTE }).code, label: "script", source: "203.0.113.9" });
  if (!phone.ok || !token.ok) throw new Error("the fixture could not sign in");
  const tokens = {
    fresh: registry.issue({ ...admin, label: "fresh", passkeyId: "key" }).token, old, email: registry.issue({ ...admin, label: "email" }).token,
    member: registry.issue({ label: "member", email: "member@example.test", scopes: ["client"] }).token, phone: phone.token, script: token.token,
  };
  registry.close();
  return tokens;
}

async function proxyTo(target: Machine) {
  const state = { down: false, lose: "" as string, block: "" as string, passed: [] as string[] };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => void (async () => {
      if (state.down) return req.socket.destroy();
      const step = req.url!.split("?")[0]!.split("/").at(-1)!;
      if (state.block === step) return req.socket.destroy();
      const answer = await fetch(`${target.url}${req.url}`, { method: req.method, headers: { "content-type": req.headers["content-type"]!, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) }, body: Buffer.concat(chunks) });
      const text = await answer.text();
      state.passed.push(step);
      if (state.lose === step) { state.lose = ""; return req.socket.destroy(); }
      res.writeHead(answer.status, { "content-type": "application/json" }).end(text);
    })().catch(() => req.socket.destroy()));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  undone.push(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { state, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function pair() {
  const [source, target] = [await machine(), await machine()];
  await source.stop();
  const tokens = signIns(source);
  await source.start();
  // Started again, it knows that something starts it whenever it stops by itself.
  await target.stop();
  await target.start();
  return { source, target, tokens, proxy: await proxyTo(target) };
}

/** Waits until this server stops to start again, and starts it. */
async function startsAgain(of: Machine): Promise<void> {
  await expect.poll(() => of.child().exitCode, { timeout: hostTimeout(60_000) }).toBe(RESTART_EXIT_CODE);
  await of.start();
}

it("clones, commits and undoes through lost answers, restarts and a new server that can't be reached", async () => {
  const { source, target, tokens, proxy } = await pair();
  const bot = (await source.request("GET", "/api/bots")).body.bots[0];
  const routine = (await source.request("POST", "/api/routines", { name: "On", prompt: "On.", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 60 * MINUTE } })).body.routine;
  expect(await source.says("Remember the blue door")).toBe(202);
  const notes = ["workspaces", bot.id, "notes.md"];
  mkdirSync(join(source.dataDir, "workspaces", bot.id), { recursive: true });
  writeFileSync(join(source.dataDir, ...notes), "The door is blue.");
  const ask = (step: string, body: unknown, token: string | undefined = tokens.fresh) => source.request("POST", `/api/clone/${step}`, body, token);
  const at = async () => (await source.request("GET", "/api/clone", undefined, tokens.old)).body.clone;

  for (const who of [undefined, tokens.member, tokens.phone, tokens.script]) {
    expect((await source.request("GET", "/api/clone", undefined, who)).status).toBeGreaterThanOrEqual(403);
    expect((await source.request("POST", "/api/clone/reserve", { address: proxy.address, code: "x" }, who)).status).toBeGreaterThanOrEqual(403);
  }
  expect(proxy.state.passed).toEqual([]);
  expect(await at()).toBeNull();
  expect((await ask("reserve", { address: proxy.address, code: "2222-3333-4444" })).status).toBe(409);
  expect(existsSync(join(target.dataDir, CLONE_MOVE_FILE)), "a wrong code left a record").toBe(false);

  proxy.state.lose = "stage";
  expect(await ask("reserve", { address: proxy.address, code: await target.code() }, tokens.old)).toMatchObject({ status: 502, body: { error: expect.stringContaining("didn't answer") } });
  const { operation } = await at();
  expect(target.record().target).toMatchObject({ operation, state: "staged" });
  expect([await source.says("Still here"), await target.says("Not yet")]).toEqual([202, 409]);
  await source.stop();
  await source.start();
  expect((await ask("reserve", { address: proxy.address, code: await target.code() })).body.clone).toMatchObject({ operation, state: "reserved", address: proxy.address, target: "staged" });
  expect((await target.request("GET", "/api/auth/sessions")).body.sessions, "the code's session stayed").toEqual([]);

  for (const who of [undefined, tokens.old, tokens.email, tokens.member, tokens.phone, tokens.script]) expect((await ask("confirm", { operation }, who ?? "")).status).toBeGreaterThanOrEqual(401);
  for (const who of [undefined, tokens.member, tokens.phone, tokens.script]) expect((await ask("undo", { operation }, who ?? "")).status).toBeGreaterThanOrEqual(401);
  expect(source.record().source.state).toBe("reserved");

  proxy.state.lose = "commit";
  await expect.poll(async () => (await ask("confirm", { operation })).status, { timeout: hostTimeout(60_000), interval: 500 }).toBe(200);
  expect(source.record().source).toMatchObject({ state: "frozen", automations: [`routine:${routine.id}`] });
  await startsAgain(target);
  await expect.poll(async () => (await at()).target, { timeout: hostTimeout(60_000), interval: 250 }).toBe("committed");
  expect(await at()).toMatchObject({ state: "frozen", committed: true, copy: null, needs: [{ kind: "routines-on", count: 1 }] });
  expect(readFileSync(join(target.dataDir, ...notes), "utf8")).toBe("The door is blue.");
  expect(JSON.stringify((await target.request("GET", "/api/bots")).body)).toContain("Remember the blue door");
  expect((await target.request("GET", "/api/routines")).body.routines.map((one: { id: string; enabled: boolean }) => [one.id, one.enabled]), "a restored routine started by itself").toEqual([[routine.id, false]]);
  expect(target.record().self, "the old server's identity came along").not.toEqual(source.record().self);
  await source.stop();
  await source.start();
  expect(await ask("confirm", { operation })).toMatchObject({ status: 200, body: { clone: { state: "frozen", target: "committed", waitsFor: [] } } });
  expect([await source.says("No more"), await target.says("Hello")]).toEqual([409, 202]);

  for (const who of [tokens.old, tokens.email]) expect((await ask("undo", { operation }, who)).status).toBe(403);
  proxy.state.down = true;
  expect(await ask("undo", { operation })).toMatchObject({ status: 200, body: { clone: { state: "frozen", target: "unreachable", problem: expect.stringContaining("didn't answer") } } });
  expect([await source.says("Still not"), await target.says("Still me")]).toEqual([409, 202]);
  proxy.state.down = false;
  proxy.state.lose = "revoke";
  expect((await ask("undo", { operation })).body.clone).toMatchObject({ state: "frozen", target: "revoked" });
  expect([await source.says("Not proven"), await target.says("Stopped")]).toEqual([409, 409]);
  await target.stop();
  await target.start();
  expect((await ask("undo", { operation })).body.clone).toMatchObject({ operation, state: "resumed", target: null });
  expect((await ask("undo", { operation })).body.clone.state).toBe("resumed");
  expect((await ask("confirm", { operation })).status).toBe(409);
  expect((await source.request("GET", "/api/routines")).body.routines.map((one: { id: string; enabled: boolean }) => [one.id, one.enabled])).toEqual([[routine.id, true]]);
  expect([await source.says("Back"), await target.says("Never again")]).toEqual([202, 409]);

  const rows = (await source.request("GET", "/api/admin-activity?limit=50")).body;
  for (const action of ["clone.reserve", "clone.confirm", "clone.undo"]) expect(JSON.stringify(rows)).toContain(action);
}, hostTimeout(300_000));

it("refuses a server in use, and a clone that ran out of time leaves nothing and gives way to the next", async () => {
  const { source, target, tokens, proxy } = await pair();
  const ask = (step: string, body: unknown) => source.request("POST", `/api/clone/${step}`, body, tokens.fresh);
  const reserve = async () => ask("reserve", { address: proxy.address, code: await target.code() });

  const extra = (await target.request("POST", "/api/bots", { name: "Ada" })).body.bot;
  expect(await reserve()).toMatchObject({ status: 409, body: { error: expect.stringContaining("isn't empty") } });
  expect((await source.request("GET", "/api/clone", undefined, tokens.fresh)).body.clone.state).toBe("cancelled");
  expect(await target.says("Mine"), "a refused stage held the server").toBe(202);
  await target.request("DELETE", `/api/bots/${extra.id}`);
  await target.stop();
  // A new server again, with a sign-in of its own.
  for (const name of replacedByClone(target.dataDir)) rmSync(join(target.dataDir, name), { recursive: true, force: true });
  const own = signIns(target);
  await target.start();

  await expect.poll(async () => (await reserve()).body.error, { timeout: hostTimeout(60_000), interval: 500 }).toBeUndefined();
  const { operation } = target.record().target;
  await target.stop();
  mkdirSync(join(target.dataDir, ".backups", "job"), { recursive: true });
  mkdirSync(join(target.dataDir, "workspaces", "copied"), { recursive: true });
  for (const path of [".backups/job/data", "workspaces/copied/notes.md", "routines.json.copied"]) writeFileSync(join(target.dataDir, path), "copied");
  const config = JSON.parse(readFileSync(join(target.dataDir, "config.json"), "utf8"));
  writeFileSync(join(target.dataDir, "config.json"), JSON.stringify({ ...config, profile: { name: "Copied" } }));
  const soon = target.record();
  // The time counts while the server starts: a slow start must not use all of it.
  soon.target.expiresAt = Date.now() + hostTimeout(20_000);
  writeFileSync(join(target.dataDir, CLONE_MOVE_FILE), JSON.stringify(soon));
  await target.start();
  expect(existsSync(join(target.dataDir, "workspaces/copied/notes.md")), "it was removed before its time").toBe(true);
  await expect.poll(() => target.child().exitCode, { timeout: hostTimeout(60_000) }).toBe(RESTART_EXIT_CODE);
  await target.start();
  expect(target.record().target).toMatchObject({ operation, state: "expired", cleaned: true });
  for (const path of [".backups/job", "workspaces/copied", "routines.json.copied"]) expect(existsSync(join(target.dataDir, path)), path).toBe(false);
  const left = JSON.parse(readFileSync(join(target.dataDir, "config.json"), "utf8"));
  expect(left).toMatchObject({ signIn: { admins: [OWNER] }, instances: config.instances });
  expect(left.profile?.name).not.toBe("Copied");
  expect((await target.request("GET", "/api/auth/session", undefined, own.old)).body.email, "its own sign-in went").toBe(OWNER);
  expect(await target.says("Nothing here")).toBe(409);

  expect((await ask("confirm", { operation })).status).toBe(409);
  expect(await source.says("Still at work")).toBe(202);
  expect((await ask("undo", { operation })).body.clone.state).toBe("cancelled");
  await expect.poll(async () => (await reserve()).status, { timeout: hostTimeout(60_000), interval: 500 }).toBe(200);
  const second = target.record().target.operation;
  expect(second).not.toBe(operation);

  // Cancelled while the new server can't hear it: asked again, it still ends there, without a new pairing code.
  proxy.state.down = true;
  expect((await ask("undo", { operation: second })).body.clone).toMatchObject({ state: "cancelled", problem: expect.stringContaining("didn't answer") });
  expect(target.record().target).toMatchObject({ operation: second, state: "staged" });
  proxy.state.down = false;
  expect((await ask("undo", { operation: second })).body.clone.problem).toBeUndefined();
  await expect.poll(() => target.child().exitCode, { timeout: hostTimeout(60_000) }).toBe(RESTART_EXIT_CODE);
  await target.start();
  expect(target.record().target).toMatchObject({ operation: second, state: "expired", cleaned: true });
}, hostTimeout(300_000));

it("goes on with the copy by itself after a restart, and an undo before its end leaves the new server empty", async () => {
  const { source, target, tokens, proxy } = await pair();
  const ask = (step: string, body: unknown) => source.request("POST", `/api/clone/${step}`, body, tokens.fresh);
  const at = async () => (await source.request("GET", "/api/clone", undefined, tokens.old)).body.clone;
  expect(await source.says("Remember the blue door")).toBe(202);
  await expect.poll(async () => (await ask("reserve", { address: proxy.address, code: await target.code() })).body.error, { timeout: hostTimeout(60_000), interval: 500 }).toBeUndefined();
  const { operation } = await at();
  proxy.state.block = "install";
  await expect.poll(async () => (await ask("confirm", { operation })).status, { timeout: hostTimeout(60_000), interval: 500 }).toBe(200);
  await expect.poll(async () => { const copy = (await at())?.copy; return copy?.step === "send" && copy.sent === copy.total; }, { timeout: hostTimeout(60_000), interval: 250 }).toBe(true);
  expect([await source.says("No"), await target.says("No")]).toEqual([409, 409]);

  await source.stop();
  await target.stop();
  await target.start();
  proxy.state.passed.length = 0;
  await source.start();
  await expect.poll(() => proxy.state.passed.includes("part"), { timeout: hostTimeout(60_000) }).toBe(true);
  proxy.state.block = "commit";
  await startsAgain(target);
  await expect.poll(async () => (await at()).copy?.step, { timeout: hostTimeout(60_000), interval: 250 }).toBe("start");
  const firstBot = ({ dataDir }: Machine) => JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8"))[0].id;
  expect(firstBot(target)).toBe(firstBot(source));
  expect(await target.says("Not yet")).toBe(409);

  expect((await ask("undo", { operation })).body.clone).toMatchObject({ state: "resumed", copy: null });
  await startsAgain(target);
  expect(target.record().target).toMatchObject({ operation, state: "expired", cleaned: true });
  expect(firstBot(target)).not.toBe(firstBot(source));
  expect(existsSync(join(target.dataDir, ".backups")), "the copy stayed").toBe(false);
  expect(await source.says("Back")).toBe(202);
  proxy.state.block = "";
  await expect.poll(async () => (await ask("reserve", { address: proxy.address, code: await target.code() })).status, { timeout: hostTimeout(60_000), interval: 500 }).toBe(200);
}, hostTimeout(300_000));
