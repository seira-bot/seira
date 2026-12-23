import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { cloudRequestSignature } from "./cloud-home.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { childEnv } from "./testing/seira-env.ts";
import { createWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
const CLI = join(dirname(SERVER), "seira.ts");
const HOST = "studio.example.test", PAIRING = "/api/cloud/pairing", HANDOFF = "/api/owner-handoff";
const key = randomBytes(32).toString("base64url");
const tokens = { owner: "", other: "" };
let child: ChildProcess, home: string, data: string, port: number, log = "";

/** node:http, because fetch does not send a Host of one's own. */
function send(method: string, path: string, { headers = {}, body }: { headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; text: string; body: Record<string, any>; cookie: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += String(chunk); });
      res.on("end", () => resolve({ status: res.statusCode!, text, body: text.startsWith("{") ? JSON.parse(text) : {}, cookie: (res.headers["set-cookie"] ?? []).map((line) => line.split(";")[0]).join("; ") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const edge = { host: HOST, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https" };
const as = (who: keyof typeof tokens) => ({ ...edge, authorization: `Bearer ${tokens[who]}` });
function signed(method: string, path: string, body: string, { headers = edge as Record<string, string>, secret = key } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
  return send(method, path, { headers: { ...headers, "x-seira-cloud-timestamp": timestamp, "x-seira-cloud-nonce": nonce, "x-seira-cloud-signature": `v1=${cloudRequestSignature(secret, timestamp, nonce, method, path, body)}` }, ...(method === "GET" ? {} : { body }) });
}
/** What the session gate says to a request without a session, for a route that does not exist. */
const closed = async (method: string) => {
  const { status, body } = await signed(method, "/api/cloud/no-such-route", method === "GET" ? "" : "{}");
  expect([401, 403]).toContain(status);
  return { status, body };
};
const request = JSON.stringify({ purpose: "browser", ownerId: "acct_1234" });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "seira-handoff-e2e-"));
  data = join(home, ".seira");
  mkdirSync(data);
  writeFileSync(join(data, "config.json"), JSON.stringify({ signIn: { admins: ["ada@example.test", "other@example.test"] } }));
  // A folder that was in use would otherwise refuse signed requests for the first half minute.
  writeFileSync(join(data, "cloud-signed-clock.json"), JSON.stringify({ v: 1, highWaterMs: 0 }));
  const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: () => ["admin", "client"] });
  tokens.owner = registry.issue({ label: "owner", email: "ada@example.test", scopes: ["admin", "client"] }).token;
  tokens.other = registry.issue({ label: "other", email: "other@example.test", scopes: ["admin", "client"] }).token;
  registry.close();
  port = await freePortBlock([0, 1]);
  child = spawn(process.execPath, [SERVER], {
    env: childEnv({ HOME: home, USERPROFILE: home, SEIRA_PORT: String(port), SEIRA_WEBHOOK_PORT: String(port + 1), SEIRA_PUBLIC_URL: `https://${HOST}`, SEIRA_BOT_BOX: "0" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { log += String(chunk); });
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited before it was ready:\n${log}`);
    expect((await send("GET", "/api/health")).status).toBe(200);
  }, { timeout: 30_000, interval: 150 });
}, 40_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

it("opens the server for its owner with a signed request, only after the owner accepted bots outside a box", async () => {
  const without = await signed("POST", PAIRING, request);
  expect(without).toMatchObject(await closed("POST"));
  expect((await send("GET", HANDOFF, { headers: as("owner") })).body).toEqual({ key: false });

  writeFileSync(join(data, "owner-handoff-key.json"), JSON.stringify({ version: 1, key, owner: { id: "acct_1234", email: "ada@example.test" }, address: `https://${HOST}` }), { mode: 0o600 });
  expect(await signed("POST", PAIRING, request)).toMatchObject({ status: 403, body: { error: "bots_outside_box" } });
  expect((await signed("POST", PAIRING, request, { secret: randomBytes(32).toString("base64url") })).body).toEqual({ error: "invalid_signature" });

  const accept = JSON.stringify({ on: true, acceptBotsOutsideBox: true });
  expect((await send("POST", HANDOFF, { body: accept })).status).toBe(403);
  expect((await send("POST", HANDOFF, { headers: as("other"), body: accept })).status).toBe(403);
  expect((await send("POST", HANDOFF, { headers: as("owner"), body: accept })).body).toMatchObject({ key: true, ready: true, owner: "ada@example.test" });

  expect(await signed("POST", PAIRING, request, { headers: { ...edge, "x-forwarded-proto": "http" } })).toMatchObject({ status: 403, body: { error: "wrong_address" } });
  const opened = await signed("POST", PAIRING, request);
  expect(opened).toMatchObject({ status: 200, body: { purpose: "browser" } });
  const { credential } = opened.body;

  const preview = await send("POST", "/api/auth/pair", { headers: edge, body: JSON.stringify({ code: credential, browser: true, preview: true }) });
  expect(preview.body).toMatchObject({ owner: "ada@example.test", selfHosted: true });
  const redeemed = await send("POST", "/api/auth/pair", { headers: edge, body: JSON.stringify({ code: credential, browser: true, cookie: true }) });
  expect(redeemed.status).toBe(200);
  expect(redeemed.cookie).not.toBe("");
  expect((await send("GET", HANDOFF, { headers: { ...edge, cookie: redeemed.cookie } })).body).toMatchObject({ key: true, ready: true });

  for (const [method, path] of [["GET", "/api/cloud/health"], ["GET", "/api/cloud/box"], ["GET", "/api/cloud/power"], ["POST", "/api/cloud/power/sleep"], ["POST", "/api/cloud/plan"], ["GET", "/api/cloud/team/admin"], ["POST", "/api/cloud/team/member-left"], ["POST", "/api/cloud/team/policy-changed"]] as const) {
    const answer = await signed(method, path, method === "GET" ? "" : "{}");
    expect(answer, path).toMatchObject(await closed(method));
  }
  expect((await send("GET", "/.well-known/seira/environment")).body.capabilities?.cloudHome).toBeUndefined();

  const backup = await createWorkspaceBackup(data, { password: "a password for this test" });
  const target = join(home, "target");
  mkdirSync(target);
  await stageWorkspaceBackup(target, backup.path, { password: "a password for this test" });
  const staged = readdirSync(target, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  expect(staged.some((path) => path.endsWith("config.json"))).toBe(true);
  for (const path of staged) {
    expect(path).not.toContain("owner-handoff");
    expect(readFileSync(path, "latin1").includes(key), path).toBe(false);
  }

  expect((await send("POST", HANDOFF, { headers: as("other"), body: JSON.stringify({ on: false }) })).body).toMatchObject({ ready: false, blocked: "off" });
  expect(await signed("POST", PAIRING, request)).toMatchObject({ status: 403, body: { error: "off" } });
  for (const secret of [key, credential]) expect(log).not.toContain(secret);
}, 60_000);

it("goes to a new owner with `seira handoff`: every sign-in of the previous one ends", async () => {
  const cli = (args: string[], input = "") => spawnSync(process.execPath, [CLI, "handoff", ...args, "--data-dir", data, "--port", String(port)], { input, encoding: "utf8", env: childEnv({ HOME: home, USERPROFILE: home }) });
  const nextKey = randomBytes(32).toString("base64url");
  const next = JSON.stringify({ version: 1, key: nextKey, owner: { id: "acct_5678", email: "bob@example.test" }, address: `https://${HOST}` });
  expect(cli(["place"], next)).toMatchObject({ status: 1 });
  expect((await send("GET", HANDOFF, { headers: as("other") })).status).toBe(200);

  const placed = cli(["place", "--new-owner"], next);
  expect(placed.stderr + placed.stdout).toContain("every sign-in of the previous owner has ended");
  expect(placed.status).toBe(0);
  for (const who of ["owner", "other"] as const) expect((await send("GET", HANDOFF, { headers: as(who) })).status).toBe(401);
  expect(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).signIn).toMatchObject({ admins: [], members: [] });
  expect((await signed("POST", PAIRING, request)).body).toEqual({ error: "invalid_signature" });
  const ask = JSON.stringify({ purpose: "browser", ownerId: "acct_5678" });
  expect(await signed("POST", PAIRING, ask, { secret: nextKey })).toMatchObject({ status: 403, body: { error: "bots_outside_box" } });

  expect(cli(["remove"])).toMatchObject({ status: 0 });
  expect(await signed("POST", PAIRING, ask, { secret: nextKey })).toMatchObject(await closed("POST"));
  expect(log + placed.stdout + placed.stderr).not.toContain(nextKey);
}, 60_000);
