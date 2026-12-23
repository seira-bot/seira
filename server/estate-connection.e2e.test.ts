import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { ROUTE_TEMPLATES } from "./access-log-routes.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEstateService } from "./testing/fake-estate-service.ts";
import { freePortBlock } from "./testing/ports.ts";
import { childEnv } from "./testing/seira-env.ts";
import { createWorkspaceBackup, stageWorkspaceBackup } from "./workspace-backup.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
const PATH = "/api/estates/connection";
const fake = fakeEstateService({ interval: 1 });
const tokens = { admin: "", other: "", member: "" };
let service: Awaited<ReturnType<typeof fake.listen>>;
let child: ChildProcess;
let home: string;
let data: string;
let base: string;
let log = "";

const api = async (method: string, path: string, as?: keyof typeof tokens) => {
  const response = await fetch(`${base}${path}`, { method, headers: as ? { authorization: `Bearer ${tokens[as]}` } : {}, signal: AbortSignal.timeout(20_000) });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, any> };
};

/** Every file below `root`, as path and text. */
const filesIn = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name)).map((path) => ({ path, text: readFileSync(path, "latin1") }));

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "seira-estates-e2e-"));
  data = join(home, ".seira");
  mkdirSync(data);
  writeFileSync(join(data, "config.json"), JSON.stringify({ signIn: { admins: ["admin@example.test", "other@example.test"], members: ["member@example.test"] } }));
  const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => (email.startsWith("member") ? ["client"] : ["admin", "client"]) });
  for (const who of ["admin", "other", "member"] as const) {
    tokens[who] = registry.issue({ label: who, email: `${who}@example.test`, scopes: who === "member" ? ["client"] : ["admin", "client"] }).token;
  }
  registry.close();
  service = await fake.listen();
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [SERVER], {
    env: childEnv({ HOME: home, USERPROFILE: home, SEIRA_PORT: String(port), SEIRA_WEBHOOK_PORT: String(port + 1), SEIRA_ACCESS_LOG: "1", SEIRA_ESTATES_SERVICE_URL: service.origin }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { log += String(chunk); });
  await vi.waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`server exited before it was ready:\n${log}`);
    expect((await fetch(`${base}/api/health`)).ok).toBe(true);
  }, { timeout: 30_000, interval: 150 });
}, 40_000);

afterAll(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await service?.close();
  if (home) await removeTempDir(home);
});

it("connects for an admin alone, and shows the credential in no answer, log line or backup", async () => {
  for (const method of ["GET", "POST", "DELETE"]) {
    expect((await api(method, PATH, "member")).status).toBe(403);
    expect((await api(method, PATH)).status).toBe(403);
  }
  expect(fake.calls).toEqual([]);

  const started = await api("POST", PATH, "admin");
  expect(started).toMatchObject({ status: 200, body: { state: "pending", code: { userCode: "ABCD-1000", warning: expect.stringContaining("only if you started") } } });
  expect((await api("GET", PATH, "other")).text).not.toContain("ABCD-1000");
  fake.decide("approved");
  await vi.waitFor(async () => expect((await api("GET", PATH, "admin")).body.state).toBe("connected"), { timeout: 10_000, interval: 200 });

  const [credential] = fake.credentials();
  expect(readFileSync(join(data, "estate-connection.json"), "utf8")).toContain(credential);

  const reads = ROUTE_TEMPLATES.filter((path) => !path.includes(":id") && path !== "/api/events" && !path.startsWith("/api/internal/"));
  let answered = 0;
  for (let at = 0; at < reads.length; at += 12) {
    await Promise.all(reads.slice(at, at + 12).map(async (path) => {
      const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${tokens.admin}` }, signal: AbortSignal.timeout(5_000) }).catch(() => null);
      const text = await response?.text().catch(() => "") ?? "";
      if (response?.ok) answered += 1;
      expect(text.includes(credential!), path).toBe(false);
    }));
  }
  expect(answered).toBeGreaterThan(30);

  const backup = await createWorkspaceBackup(data, { password: "a password for this test" });
  const target = join(home, "target");
  mkdirSync(target);
  await stageWorkspaceBackup(target, backup.path, { password: "a password for this test" });
  const staged = filesIn(target);
  expect(staged.some((file) => file.path.endsWith("config.json"))).toBe(true);
  for (const file of staged) {
    expect(file.path).not.toContain("estate-connection");
    expect(file.text.includes(credential!), file.path).toBe(false);
  }

  expect((await api("DELETE", PATH, "other")).body).toEqual({ state: "none", revoked: true });
  expect(existsSync(join(data, "estate-connection.json"))).toBe(false);
  expect(fake.connections[0]!.state).toBe("ended");
  // The admin activity, the event logs and everything else that the server wrote.
  for (const file of filesIn(data)) expect(file.text.includes(credential!), file.path).toBe(false);
  expect(log).toContain("estates: connected");
  expect(log).toContain(`GET ${PATH} 200`);
  expect(log.includes(credential!)).toBe(false);
  expect(log).not.toContain("ABCD-1000");
}, 90_000);

it("lets an admin alone read where new Estates go, and refuses a way that can't publish yet", async () => {
  const target = "/api/estates/target";
  for (const who of ["member", undefined] as const) expect((await api("GET", target, who)).status).toBe(403);
  expect(await api("GET", target, "admin")).toMatchObject({ status: 200, body: { server: null, link: false, target: null, chosen: null } });
  const put = (as: keyof typeof tokens) => fetch(`${base}${target}`, { method: "PUT", headers: { authorization: `Bearer ${tokens[as]}`, "content-type": "application/json" }, body: '{"target":"link"}', signal: AbortSignal.timeout(20_000) });
  expect((await put("member")).status).toBe(403);
  expect((await put("admin")).status).toBe(409);
  expect(existsSync(join(data, "estate-target.json"))).toBe(false);
});
