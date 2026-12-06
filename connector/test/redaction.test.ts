import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Agent } from "../src/agent.ts";
import { AuditLog, verifyAudit } from "../src/audit.ts";
import { enroll } from "../src/enroll.ts";
import { sendLocalJob, serveLocalJobs } from "../src/local.ts";
import { forgetSecrets, isCredentialName, redact, redactJson, registerHomeSecrets, registerSecret } from "../src/log.ts";
import { checkHomeEnv, type HostFacts, type JobReply } from "../src/protocol.ts";
import { HOME_SECRET_ENV } from "../src/settings.ts";
import { StateStore } from "../src/state.ts";
import { FakeAdmin } from "./fake-admin.ts";

const SECRET = 'Tok/en+"quoted"\\back é 0123456789';
const HOME_ENV = {
  SEIRA_CLOUD_ROLE: "home", SEIRA_CLOUD_MACHINE_ID: "machine-1", SEIRA_CLOUD_ADMIN_URL: "https://cloud.example.test", SEIRA_PUBLIC_URL: "https://home.example.test",
  SEIRA_CLOUD_BOOTSTRAP_SECRET: "bootstrap-secret-0123456789",
};
const host: HostFacts = { os: "Ubuntu 24.04.3 LTS", kernel: "6.8.0", arch: "x86_64", cpus: 4, memMb: 16_000, diskGb: 120, docker: "28.0.4", apparmor: true, userns: true };
const connector = { version: "1.0.0", protocol: 2 as const, image: null };

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
beforeEach(forgetSecrets);
afterEach(async () => {
  forgetSecrets();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-connector-redaction-"));
  dirs.push(dir);
  return dir;
};

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("secret redaction", () => {
  it("replaces each form of a secret", () => {
    registerSecret(SECRET);
    for (const form of [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET).slice(1, -1)]) {
      expect(redact(`before ${form} after`), form).toBe("before [secret] after");
    }
    expect(redact(`${SECRET} and ${SECRET}`)).toBe("[secret] and [secret]");
  });

  it("keeps no value that is not a string or is shorter than 8 characters, and the home's environment refuses such a secret", () => {
    for (const value of [undefined, null, 12345678, "", "short", "1234567"]) registerSecret(value);
    expect(redact("short 1234567 12345678")).toBe("short 1234567 12345678");
    expect(checkHomeEnv({ ...HOME_ENV, SEIRA_CLOUD_BOOTSTRAP_SECRET: "1234567" })).toEqual({ ok: false, message: "env value of SEIRA_CLOUD_BOOTSTRAP_SECRET must be empty or at least 8 characters" });
  });

  it("holds the home's secret environment to the length and encoding the registry can hide", () => {
    const refused = (extra: Record<string, string>) => checkHomeEnv({ ...HOME_ENV, ...extra });
    expect(refused({ SEIRA_OTHER_TOKEN: "12345" })).toEqual({ ok: false, message: "env value of SEIRA_OTHER_TOKEN must be empty or at least 8 characters" });
    expect(refused({ SEIRA_CLOUD_X_TOKEN: "abcdefgh\uD800" })).toEqual({ ok: false, message: "env value of SEIRA_CLOUD_X_TOKEN holds text that cannot be encoded" });
    expect(refused({ SEIRA_CLOUD_X_TOKEN: "" }).ok).toBe(true);
    expect(refused({ SEIRA_CLOUD_MACHINE_ID: "m1" }).ok).toBe(true);
    const eight = "a b&\"c\\8";
    expect(eight).toHaveLength(8);
    const accepted = refused({ SEIRA_OTHER_TOKEN: eight });
    expect(accepted.ok).toBe(true);
    registerHomeSecrets((accepted as { value: Record<string, string> }).value);
    for (const form of [eight, encodeURIComponent(eight), JSON.stringify(eight).slice(1, -1)]) expect(redact(`x ${form} y`), form).toBe("x [secret] y");
    for (const name of HOME_SECRET_ENV) expect(isCredentialName(name), name).toBe(true);
  });

  it("replaces the longer secret whole", () => {
    const short = "abcdefgh";
    const long = "abcdefgh-LONGER-ijklmnop";
    for (const order of [[short, long], [long, short]]) {
      forgetSecrets();
      for (const value of order) registerSecret(value);
      expect(redact(`x ${long} y ${short} z`), order.join()).toBe("x [secret] y [secret] z");
    }
  });

  it("restores redaction from the state folder", () => {
    const dir = folder();
    const first = new StateStore(dir);
    first.saveAgent({ version: 2, admin: "https://admin.example", boxId: "box_1", teamId: "t1", publicKey: "pub", privateKey: "private-key-0123456789", adminKeys: {}, enrolledAt: 1 });
    first.saveHomeEnv({ SEIRA_CLOUD_BOOTSTRAP_SECRET: "bootstrap-secret-0123456789", SEIRA_PUBLIC_URL: "https://home.example.test" });
    forgetSecrets();
    expect(redact("private-key-0123456789 bootstrap-secret-0123456789")).toBe("private-key-0123456789 bootstrap-secret-0123456789");
    new StateStore(dir);
    expect(redact("private-key-0123456789 bootstrap-secret-0123456789 https://home.example.test")).toBe("[secret] [secret] https://home.example.test");
  });

  it("registers every home secret name", () => {
    const env: Record<string, string> = { SEIRA_PUBLIC_URL: "https://public.example.test", PLAIN_NAME: "plain-value-0123456789" };
    for (const [index, name] of HOME_SECRET_ENV.entries()) env[name] = `secret-value-${index}-0123456789`;
    for (const suffix of ["SECRET", "TOKEN", "GRANT", "KEY", "PASSWORD"]) env[`OTHER_${suffix}`] = `other-${suffix}-0123456789`;
    registerHomeSecrets(env);
    for (const [name, value] of Object.entries(env)) {
      const secret = HOME_SECRET_ENV.includes(name as never) || /(?:SECRET|TOKEN|GRANT|KEY|PASSWORD)$/.test(name);
      expect(redact(value), name).toBe(secret ? "[secret]" : value);
    }
  });

  it("keeps JSON valid when a value holds a secret", () => {
    registerSecret(SECRET);
    const text = redactJson({ message: `failed with ${SECRET}`, nested: [{ again: JSON.stringify(SECRET) }], count: 3 });
    expect(JSON.parse(text)).toEqual({ message: "failed with [secret]", nested: [{ again: '"[secret]"' }], count: 3 });
  });

  it("redacts a reply and a heartbeat and keeps JSON valid", async () => {
    const admin = new FakeAdmin();
    await admin.listen();
    cleanups.push(() => admin.close());
    const record = await enroll({ admin: admin.origin, code: admin.mintCode(), host, connector });
    registerSecret(SECRET);
    const agent = new Agent({
      identity: () => record,
      log: () => {},
      heartbeatMs: 100,
      nextCount: (() => { let count = 0; return () => ++count; })(),
      heartbeat: async () => ({ heartbeat: { host: { ...host }, home: { state: "running", image: null, health: null }, connector: { ...connector, note: `from ${SECRET}` } } }) as never,
      handle: async (job) => ({ id: job.id, ok: true, result: { text: `ran with ${SECRET}` } }) as unknown as JobReply,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.connected);
    const reply = await admin.job("host-health", {});
    await until(() => admin.heartbeats.length >= 1);
    expect(reply).toMatchObject({ ok: true, result: { text: "ran with [secret]" } });
    expect(admin.heartbeats[0]).toMatchObject({ connector: { note: "from [secret]" } });
    const everything = JSON.stringify([admin.replies, admin.heartbeats]);
    for (const form of [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET).slice(1, -1)]) expect(everything).not.toContain(form);
  });

  it("redacts an audit line and keeps the chain", () => {
    const file = join(folder(), "audit.jsonl");
    registerSecret(SECRET);
    const audit = new AuditLog(file);
    audit.append({ event: "step", id: "u1", type: "update", step: `failed: ${SECRET}` });
    audit.append({ event: "step", id: "u1", type: "update", step: `again: ${encodeURIComponent(SECRET)}`, detail: { why: JSON.stringify(SECRET) } });
    const text = readFileSync(file, "utf8");
    for (const form of [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET).slice(1, -1)]) expect(text).not.toContain(form);
    expect(text).toContain("failed: [secret]");
    expect(verifyAudit(text)).toEqual({ ok: true, lines: 2 });
  });

  it("redacts the saved status", () => {
    const store = new StateStore(folder());
    registerSecret(SECRET);
    store.saveStatus({ lastError: `cannot reach Seira with ${SECRET}` });
    expect(store.status().lastError).toBe("cannot reach Seira with [secret]");
    expect(readFileSync(store.path("status.json"), "utf8")).not.toContain(SECRET);
    store.saveStatus({ lastError: null });
    expect(store.status().lastError).toBeNull();
  });
  it("redacts a local job's reply", async () => {
    registerSecret(SECRET);
    const socket = join(folder(), "jobs.sock");
    const server = await serveLocalJobs(socket, { submit: async (job) => ({ id: job.id, ok: false, error: { code: "docker", message: `Docker said ${SECRET}` } }) }, () => {});
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const reply = await sendLocalJob(socket, "update", { image: `ghcr.io/seira-bot/seira-cloud-home@sha256:${"a".repeat(64)}` });
    expect(reply).toMatchObject({ ok: false, error: { code: "docker", message: "Docker said [secret]" } });
  });
});
