import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { flushAdminActivity, readAdminActivityRange, recordAdminAction } from "./admin-activity.ts";
import { createServerLifecycle, type ServerLifecycle } from "./server-lifecycle.ts";
import type { RequestAuth } from "./request-auth.ts";
import { requiredScope } from "./request-auth.ts";
import { mayUpdateServer } from "./routes/update-check.ts";
import {
  createServerUpdater, endOf, parseRun, parseRunner, readHostFacts, REQUEST_GAP_MS, RUN_LIMIT_MS, runLimitOf, runOf, serverUpdateStatus, serviceRunnerSetup, START_WAIT_MS, withdrawRequest,
  type HostFacts, type HostRun, type PendingUpdate,
} from "./server-update.ts";
import type { UpdateCheck } from "./update-check.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await flushAdminActivity(join(dir, "data"));
    rmSync(dir, { recursive: true, force: true });
  }
});

const NOW = 1_800_000_000_000;
const available: UpdateCheck = { current: "0.1.150", install: "docker", latest: "0.1.151", available: true, command: "git pull && ./update.sh" };
const runner: HostFacts = { runner: { layout: "installer", dir: "/opt/seira", held: false, release: true }, writable: true, last: { run: 3, state: "done", result: "updated", at: NOW - 86_400_000 } };

/** The two folders the installer's compose.yaml gives the server, as the runner leaves them, and a data folder. */
function host(options: { runnerFile?: string | null; last?: string; writable?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "seira-server-update-"));
  dirs.push(root);
  const dir = join(root, "seira-update");
  const data = join(root, "data");
  mkdirSync(join(dir, "request"), { recursive: true });
  mkdirSync(join(dir, "status"), { recursive: true });
  mkdirSync(data);
  if (options.runnerFile !== null) writeFileSync(join(dir, "status", "runner"), options.runnerFile ?? "layout=installer\ndir=/opt/seira\nheld=no\n");
  writeFileSync(join(dir, "status", "last"), options.last ?? "run=3\nstate=done\nresult=updated\nat=1700000000\nran=1700000000\n");
  if (options.writable === false) chmodSync(join(dir, "request"), 0o500);
  const request = join(dir, "request", "request");
  return { root, dir, data, request, finish: (text: string) => writeFileSync(join(dir, "status", "last"), text) };
}

const idleLifecycle = () => createServerLifecycle({ moving: () => false, updating: () => false });

function updater(
  box: ReturnType<typeof host>,
  options: { version?: string; check?: UpdateCheck; now?: () => number; turns?: number; install?: "docker" | "npm"; lifecycle?: Pick<ServerLifecycle, "hold" | "exclusive"> } = {},
) {
  return createServerUpdater({
    dir: box.dir, dataDir: box.data, install: options.install ?? "docker", version: options.version ?? "0.1.150",
    check: async () => options.check ?? available, activeTurns: () => options.turns ?? 0, now: options.now ?? (() => NOW),
    lifecycle: options.lifecycle ?? idleLifecycle(),
  });
}

const SERVICE_RUNNER = "layout=service\ndir=/home/user/.local\nheld=no\nrelease=yes\nunit=seira\n";
const npmCheck: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };

const admin = { kind: "session", sessionId: "s1", label: "Laptop", email: "owner@example.test" } as const;

describe("what the host's runner wrote", () => {
  it("reads only the fields it knows, in the shapes it expects", () => {
    expect(parseRunner("layout=installer\ndir=/opt/seira\nheld=no\nrelease=yes\n")).toEqual({ layout: "installer", dir: "/opt/seira", held: false, release: true });
    expect(parseRunner("layout=compose\ndir=/srv/Seira/deploy\nheld=yes\nrelease=no\n")).toEqual({ layout: "compose", dir: "/srv/Seira/deploy", held: true, release: false });
    expect(parseRunner("layout=installer\ndir=/opt/seira\nheld=no\nrelease=unknown\n")).toMatchObject({ release: true });
    expect(parseRunner("layout=service\ndir=/home/user/.local\nheld=no\nrelease=yes\nunit=seira-two\n")).toEqual({ layout: "service", dir: "/home/user/.local", held: false, release: true, unit: "seira-two" });
    expect(parseRunner("layout=service\ndir=/home/user/.local\nheld=yes\n")).toMatchObject({ held: true, unit: "seira" });
    expect(parseRunner("layout=service\ndir=/home/user/.local\nunit=a b;c\n")).toMatchObject({ unit: "seira" });
    expect(parseRunner("layout=installer\ndir=/opt/seira\nunit=other\n")).not.toHaveProperty("unit");
    for (const bad of [null, "", "layout=podman\ndir=/opt/x", "layout=installer\ndir=relative", "layout=installer\ndir=/opt/x; rm -rf /"]) expect(parseRunner(bad), String(bad)).toBeNull();
    expect(parseRun("run=4\nstate=running\nat=1700000000\nran=1700000000\n")).toEqual({ run: 4, state: "running", at: 1_700_000_000_000 });
    expect(parseRun("run=4\nstate=done\nresult=rolled-back\nat=1700000000\n")).toEqual({ run: 4, state: "done", result: "rolled-back", at: 1_700_000_000_000 });
    expect(parseRun("run=5\nstate=done\nresult=not-retried\nat=1\nversion=0.1.151\n")).toEqual({ run: 5, state: "done", result: "not-retried", at: 1000, version: "0.1.151" });
    expect(parseRun("run=5\nstate=done\nresult=stale\nat=1\nversion=x;y\n")).toEqual({ run: 5, state: "done", result: "stale", at: 1000 });
    expect(parseRun("run=6\nstate=done\nresult=unsafe\nat=1\ndetail=/opt root:staff 775\n")).toEqual({ run: 6, state: "done", result: "unsafe", at: 1000, detail: "/opt root:staff 775" });
    expect(parseRun("run=6\nstate=done\nresult=unsafe\nat=1\ndetail=/opt $(x) 775\n")).toEqual({ run: 6, state: "done", result: "unsafe", at: 1000 });
    expect(parseRun("run=7\nstate=done\nresult=no-room\nat=1\n")).toMatchObject({ result: "no-room" });
    for (const bad of ["run=x\nstate=done\nresult=updated\nat=1", "run=1\nstate=done\nresult=whatever\nat=1", "run=1\nstate=done\nat=1", "run=1\nstate=odd\nat=1"]) expect(parseRun(bad), bad).toBeNull();
  });

  it("knows the runner is there only when its file is, and the request folder takes a file", () => {
    const box = host();
    expect(readHostFacts(box.dir)).toMatchObject({ runner: { layout: "installer" }, writable: true, last: { run: 3 } });
    expect(readHostFacts(undefined)).toEqual({ runner: null, writable: false, last: null });
    expect(readHostFacts(host({ runnerFile: null }).dir).runner).toBeNull();
    // Folder modes are POSIX's; the server runs in a Linux container.
    if (process.platform !== "win32" && process.getuid?.() !== 0) expect(readHostFacts(host({ writable: false }).dir).writable).toBe(false);
  });
});

describe("the service runner's request folder", () => {
  it("takes a request on an npm install", async () => {
    const box = host({ runnerFile: "layout=service\ndir=/home/user/.local\nheld=no\nrelease=yes\nunit=seira\n" });
    const npm: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };
    const answer = await updater(box, { install: "npm", check: npm }).request(admin);
    expect(answer.status).toBe(202);
    expect(existsSync(box.request)).toBe(true);
    const refused = await updater(host({ runnerFile: "layout=installer\ndir=/opt/seira\nheld=no\n" }), { install: "npm", check: npm }).request(admin);
    expect(refused.status).toBe(409);
  });
});

describe("the button's state", () => {
  const status = (patch: Partial<Parameters<typeof serverUpdateStatus>[0]>) =>
    serverUpdateStatus({ install: "docker", check: available, facts: runner, pending: null, version: "0.1.150", activeTurns: 2, now: NOW, ...patch });

  it("offers the button only on a Docker install whose host has the runner, and says the commands it stands for", () => {
    expect(status({})).toEqual({
      mode: "button", layout: "docker", current: "0.1.150", latest: "0.1.151", available: true, activeTurns: 2,
      command: "cd /opt/seira && sudo ./update.sh", rollback: "cd /opt/seira && sudo ./update.sh --rollback",
      logs: "cd /opt/seira && sudo docker compose logs --tail 50 seira", setup: "cd /opt/seira && sudo ./update-runner.sh --install",
    });
    expect(status({ facts: { ...runner, runner: { ...runner.runner!, held: true } } }).mode).toBe("held");
  });

  it("offers the button on an npm install whose host has the service runner, and never crosses the two layouts", () => {
    const service: HostFacts = { ...runner, runner: { layout: "service", dir: "/home/user/.local", held: false, release: true, unit: "seira" } };
    const npm: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };
    expect(status({ install: "npm", check: npm, facts: service })).toEqual({
      mode: "button", layout: "service", current: "0.1.150", latest: "0.1.151", available: true, activeTurns: 2,
      command: "sudo seira-service-update --now", rollback: "sudo seira-service-update --rollback", logs: "sudo journalctl -u seira -n 50 --no-pager",
      setup: "curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/v0.1.150/deploy/service-update-runner.sh -o service-update-runner.sh && sudo bash service-update-runner.sh --install",
    });
    const named = { ...service, runner: { ...service.runner!, unit: "seira-two", held: true } };
    expect(status({ install: "npm", check: npm, facts: named })).toMatchObject({ mode: "held", logs: "sudo journalctl -u seira-two -n 50 --no-pager" });
    expect(status({ install: "npm", check: npm, facts: { ...service, writable: false } })).toMatchObject({ mode: "command", command: "npm install -g @seira-bot/seira@0.1.151" });
    expect(status({ install: "npm", check: npm, facts: runner })).toMatchObject({ mode: "command", command: "npm install -g @seira-bot/seira@0.1.151" });
    expect(status({ install: "docker", facts: service })).toMatchObject({ mode: "command", command: "git pull && ./update.sh" });
  });

  it("tells an npm service with no host runner how to put one in place", () => {
    const npm: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };
    const none: HostFacts = { runner: null, writable: false, last: null };
    expect(status({ install: "npm", check: npm, facts: none, service: true })).toMatchObject({
      mode: "command", why: "no-runner", command: "npm install -g @seira-bot/seira@0.1.151", setup: serviceRunnerSetup("0.1.150"),
    });
    const plain = status({ install: "npm", check: npm, facts: none });
    expect(plain).not.toHaveProperty("setup");
    expect(plain).not.toHaveProperty("why");
    const service: HostFacts = { ...runner, runner: { layout: "service", dir: "/opt/seira-npm", held: false, release: true, unit: "seira" } };
    expect(status({ install: "npm", check: npm, facts: service, service: true })).toMatchObject({ mode: "button", layout: "service" });
    expect(status({ install: "docker", facts: none, service: true })).not.toHaveProperty("why");
  });

  it("offers no runner setup command for a version that is not a release", () => {
    const npm: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };
    const none: HostFacts = { runner: null, writable: false, last: null };
    const noRunner = status({ install: "npm", check: npm, facts: none, service: true, version: "dev" });
    expect(noRunner).toMatchObject({ mode: "command", command: "npm install -g @seira-bot/seira@0.1.151" });
    expect(noRunner).not.toHaveProperty("setup");
    expect(noRunner).not.toHaveProperty("why");
    const service: HostFacts = { ...runner, runner: { layout: "service", dir: "/opt/seira-npm", held: false, release: true, unit: "seira" } };
    const withRunner = status({ install: "npm", check: npm, facts: service, service: true, version: "0.1.198; id" });
    expect(withRunner).toMatchObject({ mode: "button", layout: "service" });
    expect(withRunner).not.toHaveProperty("setup");
  });

  it("builds the runner setup command only from a release version", () => {
    expect(serviceRunnerSetup("0.1.198")).toBe(
      "curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/v0.1.198/deploy/service-update-runner.sh -o service-update-runner.sh && sudo bash service-update-runner.sh --install",
    );
    for (const bad of ["dev", "", "0.1.198-beta.1", "0.1.198; rm -rf /", "0.1.198 && id", "$(id)", "0.1", "01.1.1"]) expect(serviceRunnerSetup(bad)).toBeUndefined();
  });

  it("never offers the button for a build of main: it says so, with the command that moves it to stable", () => {
    expect(status({ facts: { ...runner, runner: { ...runner.runner!, release: false } } })).toMatchObject({
      mode: "command", why: "unreleased", command: "cd /opt/seira && sudo ./update.sh",
    });
  });

  it("shows the command, not the button, when the check follows every release, which update.sh does not take", () => {
    const newest: UpdateCheck = { ...available, channel: "newest", latest: "0.1.152", command: "git pull && ./update.sh --version 0.1.152" };
    expect(status({ check: newest, followsStable: false })).toMatchObject({ mode: "command", command: "git pull && ./update.sh --version 0.1.152" });
    // Before a first version is made stable, the check and update.sh both take the newest release: the button stays.
    expect(status({ check: { ...available, channel: "newest" }, followsStable: true }).mode).toBe("button");
  });

  it("shows the command to run instead wherever the button could not work", () => {
    expect(status({ facts: { runner: null, writable: false, last: null } })).toMatchObject({ mode: "command", command: "git pull && ./update.sh" });
    expect(status({ facts: { ...runner, writable: false } }).mode).toBe("command");
    const npm: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };
    expect(status({ install: "npm", check: npm })).toMatchObject({ mode: "command", command: "npm install -g @seira-bot/seira@0.1.151" });
    // A runner's files somewhere else than a container are never the button: npm and Podman get their commands.
    expect(status({ install: "podman", check: { ...available, install: "podman", command: undefined } })).toMatchObject({ mode: "command" });
  });

  it("never shows anything for this computer's app or a Cloud we run", () => {
    expect(status({ install: "managed" })).toEqual({ mode: "none", current: "0.1.150", latest: "0.1.151", available: true, activeTurns: 2 });
    expect(status({ install: "desktop" }).mode).toBe("none");
  });

  it("passes the run through, and counts the gap between requests unless the request was never sent", () => {
    const run = { outcome: "running" as const, from: "0.1.150", at: NOW };
    expect(status({ run })).toMatchObject({ mode: "button", run });
    const host: PendingUpdate = { at: NOW, baseline: 3, from: "0.1.150", id: "req-0001", ended: { at: NOW, by: "host", outcome: "updated" } };
    expect(status({ pending: host, now: NOW + 1000 }).retryAt).toBe(NOW + REQUEST_GAP_MS);
    expect(status({ pending: { at: NOW, baseline: 3, from: "0.1.150", id: "req-0001" }, now: NOW + 1000 }).retryAt).toBe(NOW + REQUEST_GAP_MS);
    expect(status({ pending: { ...host, ended: { at: NOW, by: "unsent", outcome: "not-changed", reason: "failed" } }, now: NOW + 1000 })).not.toHaveProperty("retryAt");
    expect(status({ pending: host, now: NOW + REQUEST_GAP_MS })).not.toHaveProperty("retryAt");
  });

  it("shows a request as requested while its file waits, running once the host took it, and its end once decided", () => {
    const pending: PendingUpdate = { at: NOW, baseline: 3, from: "0.1.150", id: "req-0001" };
    expect(runOf(pending, true, NOW + 1000)).toEqual({ outcome: "requested", from: "0.1.150", at: NOW, id: "req-0001" });
    expect(runOf(pending, false, NOW + 1000)).toEqual({ outcome: "running", from: "0.1.150", at: NOW, id: "req-0001" });
    const ended = (end: Partial<NonNullable<PendingUpdate["ended"]>>): PendingUpdate => ({ ...pending, ended: { at: NOW + 60_000, by: "host", outcome: "updated", ...end } });
    expect(runOf(ended({ to: "0.1.151" }), false, NOW + 61_000)).toEqual({ outcome: "updated", from: "0.1.150", to: "0.1.151", at: NOW, id: "req-0001" });
    expect(runOf(ended({ outcome: "not-changed", reason: "not-retried", target: "0.1.151", detail: "/opt root:staff 775" }), true, NOW + 61_000)).toEqual({
      outcome: "not-changed", reason: "not-retried", target: "0.1.151", detail: "/opt root:staff 775", from: "0.1.150", at: NOW, id: "req-0001",
    });
    expect(runOf({ ...ended({ outcome: "rolled-back" }), id: undefined }, false, NOW + 61_000)).toMatchObject({ outcome: "rolled-back" });
    expect(runOf(ended({}), false, NOW + 60_000 + 60 * 60_000)?.outcome).toBe("updated");
    expect(runOf(ended({}), false, NOW + 60_000 + 60 * 60_000 + 1)).toBeUndefined();
    expect(runOf(null, false, NOW)).toBeUndefined();
  });
});

describe("how a request ends", () => {
  const pending: PendingUpdate = { at: NOW, baseline: 3, from: "0.1.150", id: "req-0001", takenAt: NOW + 1000 };
  const done = (patch: Partial<HostRun> = {}): HostRun => ({ run: 4, state: "done", result: "updated", at: NOW + 60_000, ...patch });
  const LIMIT = RUN_LIMIT_MS.docker;
  const end = (last: HostRun | null, over: { pending?: PendingUpdate; waiting?: boolean; limit?: number; version?: string; now?: number } = {}) =>
    endOf(over.pending ?? pending, last, over.waiting ?? false, over.limit ?? LIMIT, over.version ?? "0.1.150", over.now ?? NOW + 61_000);

  it("has a limit for each runner layout, and the longer one when the layout is unknown", () => {
    expect(RUN_LIMIT_MS).toEqual({ docker: 4 * 60 * 60_000 + 5 * 60_000, service: 2 * 60 * 60_000 + 5 * 60_000 });
    expect(runLimitOf({ layout: "service", dir: "/x", held: false, release: true })).toBe(RUN_LIMIT_MS.service);
    expect(runLimitOf({ layout: "installer", dir: "/x", held: false, release: true })).toBe(RUN_LIMIT_MS.docker);
    expect(runLimitOf({ layout: "compose", dir: "/x", held: false, release: true })).toBe(RUN_LIMIT_MS.docker);
    expect(runLimitOf(null)).toBe(RUN_LIMIT_MS.docker);
  });

  it("is never decided while the request file is still there, whatever run the host reports", () => {
    expect(end(done(), { waiting: true })).toBeNull();
    expect(end(null, { waiting: true, now: NOW + 10 * LIMIT })).toBeNull();
    expect(end({ run: 4, state: "running", at: NOW }, { waiting: true, now: NOW + 10 * LIMIT })).toBeNull();
  });

  it("takes the host's outcome from a done run after the baseline", () => {
    expect(end(done(), { version: "0.1.151" })).toEqual({ by: "host", outcome: "updated", to: "0.1.151" });
    expect(end(done())).toEqual({ by: "host", outcome: "unchanged", to: "0.1.150" });
    expect(end(done({ result: "rolled-back" }))).toMatchObject({ by: "host", outcome: "rolled-back" });
    expect(end(done({ result: "rollback-failed" }))).toMatchObject({ by: "host", outcome: "rollback-failed" });
    expect(end(done({ result: "too-soon" }))).toMatchObject({ by: "host", outcome: "not-changed", reason: "too-soon" });
    expect(end(done({ result: "not-retried", version: "0.1.151", detail: "/opt root:staff 775" }))).toEqual({
      by: "host", outcome: "not-changed", reason: "not-retried", to: "0.1.150", target: "0.1.151", detail: "/opt root:staff 775",
    });
  });

  it("does not take a run at or before the baseline for its own", () => {
    expect(end(done({ run: 3 }))).toBeNull();
    expect(end(done({ run: 2 }))).toBeNull();
    expect(end(null)).toBeNull();
    expect(end({ run: 3, state: "running", at: NOW }, { now: NOW + 10 * LIMIT })).toMatchObject({ by: "run-limit" });
  });

  it("ends a request of a version that kept no id as not started, when the host reports no run after it", () => {
    const legacy: PendingUpdate = { at: NOW, baseline: 3, from: "0.1.150" };
    expect(end(done({ run: 3 }), { pending: legacy })).toEqual({ by: "legacy", outcome: "not-started" });
    expect(end(null, { pending: legacy })).toEqual({ by: "legacy", outcome: "not-started" });
    expect(end(done(), { pending: legacy })).toMatchObject({ by: "host", outcome: "unchanged" });
    expect(end(null, { pending: legacy, waiting: true })).toBeNull();
  });

  it("waits for a host run that is running until its limit after its own start, not after the request was taken", () => {
    const running: HostRun = { run: 4, state: "running", at: NOW + 5 * 60 * 60_000 };
    expect(end(running, { now: running.at + LIMIT })).toBeNull();
    expect(end(running, { now: running.at + LIMIT + 1 })).toEqual({ by: "run-limit", to: "0.1.150", outcome: "not-changed", reason: "failed" });
    expect(end(running, { now: running.at + LIMIT + 1, version: "0.1.151" })).toEqual({ by: "run-limit", to: "0.1.151", outcome: "updated" });
    expect(end(running, { now: running.at + 1000 })).toBeNull();
    expect(end(running, { now: running.at + 1000, limit: 500 })).toMatchObject({ by: "run-limit" });
  });

  it("counts the limit from the time the request was taken when the host wrote no run, and never when that time is unknown", () => {
    expect(end(null, { now: pending.takenAt! + LIMIT })).toBeNull();
    expect(end(null, { now: pending.takenAt! + LIMIT + 1 })).toMatchObject({ by: "run-limit", outcome: "not-changed", reason: "failed" });
    expect(end(null, { now: pending.takenAt! + RUN_LIMIT_MS.service + 1, limit: RUN_LIMIT_MS.service })).toMatchObject({ by: "run-limit" });
    expect(end(null, { pending: { ...pending, takenAt: undefined }, now: NOW + 10 * LIMIT })).toBeNull();
  });
});

describe("a request", () => {
  it.each(["restarting", "moving", "unknown"] as const)("is refused while the lifecycle guard says %s, and writes nothing", async (held) => {
    const box = host();
    const guarded = createServerUpdater({
      dir: box.dir, dataDir: box.data, install: "docker", version: "0.1.150", check: async () => available, activeTurns: () => 0, now: () => NOW,
      lifecycle: { hold: async () => held, exclusive: (work) => work() },
    });
    expect(await guarded.request(admin)).toMatchObject({ status: 409, body: { code: held } });
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(join(box.data, "server-update.json"))).toBe(false);
  });

  it("leaves a file the host only needs to see, records it for after the restart, and logs who asked", async () => {
    const box = host();
    const done = await updater(box).request(admin);
    expect(done.status).toBe(202);
    expect((done.body.status as { run: unknown }).run).toEqual({ outcome: "requested", from: "0.1.150", at: NOW, id: expect.any(String) });
    expect(readFileSync(box.request, "utf8")).toMatch(/^[0-9a-f-]{36}\n$/);
    expect(JSON.parse(readFileSync(join(box.data, "server-update.json"), "utf8"))).toEqual({ at: NOW, baseline: 3, from: "0.1.150", id: expect.any(String), actor: admin });
    await flushAdminActivity(box.data);
    const rows = readAdminActivityRange(box.data, { from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });
    expect(rows).toEqual([expect.objectContaining({ category: "config", action: "update.server", target: { kind: "server", id: done.body.request, name: "0.1.150 → 0.1.151" }, actor: admin })]);
  });

  it("sends the request id back in the run, and makes one when none was sent", async () => {
    const box = host();
    const done = await updater(box).request(admin, { id: "req-0001" });
    expect(done).toMatchObject({ status: 202, body: { request: "req-0001", status: { run: { outcome: "requested", id: "req-0001" } } } });
    expect(JSON.parse(readFileSync(join(box.data, "server-update.json"), "utf8"))).toMatchObject({ id: "req-0001" });
    const other = host();
    const made = await updater(other).request(admin);
    expect(made.body.request).toMatch(/^[0-9a-f-]{36}$/);
    expect((made.body.status as { run: { id: string } }).run.id).toBe(made.body.request);
  });

  it("is refused while a bot works, unless the person accepted that it stops", async () => {
    const box = host();
    const busy = updater(box, { turns: 1 });
    expect(await busy.request(admin)).toMatchObject({ status: 409, body: { code: "working", status: { activeTurns: 1 } } });
    expect(await busy.request(admin, { interrupt: false })).toMatchObject({ status: 409, body: { code: "working" } });
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(join(box.data, "server-update.json"))).toBe(false);
    expect((await busy.request(admin, { interrupt: true })).status).toBe(202);
    expect(existsSync(box.request)).toBe(true);
  });

  it("says unknown, and writes nothing, when the turn count can't be read", async () => {
    for (const turns of [Number.NaN, -1, 1.5]) {
      const box = host();
      const guarded = createServerUpdater({
        dir: box.dir, dataDir: box.data, install: "docker", version: "0.1.150", check: async () => available, activeTurns: () => turns, now: () => NOW,
        lifecycle: { hold: async () => null, exclusive: (work) => work() },
      });
      expect(await guarded.request(admin, { interrupt: true }), String(turns)).toMatchObject({ status: 409, body: { code: "unknown" } });
      expect(existsSync(box.request)).toBe(false);
      expect(existsSync(join(box.data, "server-update.json"))).toBe(false);
    }
  });

  it("puts a lifecycle hold before the working refusal", async () => {
    const box = host();
    const guarded = createServerUpdater({
      dir: box.dir, dataDir: box.data, install: "docker", version: "0.1.150", check: async () => available, activeTurns: () => 1, now: () => NOW,
      lifecycle: { hold: async () => "moving", exclusive: (work) => work() },
    });
    expect(await guarded.request(admin)).toMatchObject({ status: 409, body: { code: "moving" } });
  });

  it("says whether an update asked from here is under way, and throws when it can't tell", async () => {
    const box = host();
    expect(await updater(box).updating()).toBe(false);
    await updater(box).request(admin);
    expect(await updater(box).updating()).toBe(true);
    rmSync(box.request);
    box.finish(DONE_UPDATED);
    expect(await updater(box, { version: "0.1.151", now: () => NOW + 130_000 }).updating()).toBe(false);
    writeFileSync(join(box.data, "server-update.json"), "not json");
    await expect(updater(box).updating()).rejects.toThrow();
    writeFileSync(join(box.data, "server-update.json"), JSON.stringify({ at: "x" }));
    await expect(updater(box).updating()).rejects.toThrow();
    writeFileSync(join(box.data, "server-update.json"), JSON.stringify({ at: NOW, baseline: 3, from: "0.1.150", ended: { at: NOW, by: "elsewhere", outcome: "updated" } }));
    await expect(updater(box).updating()).rejects.toThrow();
  });

  it("asks the host to check its remembered answer again when that named an older version than this server's check", async () => {
    const stale = host({ last: "run=3\nstate=done\nresult=updated\nat=1700000000\nran=0\nversion=0.1.150\n" });
    expect((await updater(stale).request(admin)).status).toBe(202);
    expect(existsSync(join(stale.dir, "request", "fresh"))).toBe(true);
    const current = host({ last: "run=3\nstate=done\nresult=updated\nat=1700000000\nran=0\nversion=0.1.151\n" });
    expect((await updater(current).request(admin)).status).toBe(202);
    expect(existsSync(join(current.dir, "request", "fresh"))).toBe(false);
  });

  it("is one at a time: a second press while one runs is answered with the running one", async () => {
    const box = host();
    const one = updater(box);
    const presses = await Promise.all([one.request(admin), one.request(admin)]);
    expect(presses.map((press) => press.status).sort()).toEqual([202, 409]);
    const again = await updater(box, { now: () => NOW + 1000 }).request(admin);
    expect(again).toMatchObject({ status: 409, body: { code: "running", status: { run: { outcome: "requested" } } } });
    box.finish("run=4\nstate=running\nat=1800000001\nran=1800000001\n");
    expect(await updater(box, { now: () => NOW + 2000 }).request(admin)).toMatchObject({ status: 409, body: { code: "running" } });
  });

  it("is refused for five minutes after the last one, and when there is nothing to update to", async () => {
    const box = host();
    expect((await updater(box).request(admin)).status).toBe(202);
    box.finish("run=4\nstate=done\nresult=refused\nat=1800000030\nran=1800000000\n");
    rmSync(box.request, { force: true });
    const soon = await updater(box, { now: () => NOW + 60_000 }).request(admin);
    expect(soon).toMatchObject({ status: 429, body: { code: "too-soon", status: { retryAt: NOW + REQUEST_GAP_MS } } });
    expect(existsSync(box.request)).toBe(false);
    expect((await updater(box, { now: () => NOW + REQUEST_GAP_MS + 1 }).request(admin)).status).toBe(202);
    const current = host();
    expect(await updater(current, { check: { ...available, available: false, latest: "0.1.150" } }).request(admin)).toMatchObject({ status: 409, body: { code: "up-to-date" } });
    expect(existsSync(current.request)).toBe(false);
  });

  it("is refused, with nothing written, where the button cannot work", async () => {
    const none = host({ runnerFile: null });
    expect(await updater(none).request(admin)).toMatchObject({ status: 409, body: { code: "unavailable", status: { mode: "command" } } });
    const held = host({ runnerFile: "layout=installer\ndir=/opt/seira\nheld=yes\n" });
    expect(await updater(held).request(admin)).toMatchObject({ status: 409, body: { code: "unavailable", status: { mode: "held" } } });
    for (const box of [none, held]) {
      expect(existsSync(box.request)).toBe(false);
      expect(readdirSync(box.data)).toEqual([]);
    }
    const managed = createServerUpdater({ dir: undefined, dataDir: host().data, install: "managed", version: "0.1.150", check: async () => available, activeTurns: () => 0, lifecycle: idleLifecycle() });
    expect(await managed.request(admin)).toMatchObject({ status: 409, body: { status: { mode: "none" } } });
  });

  it("withdraws a request the host never took, so a runner switched on later does not act on it", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    writeFileSync(join(box.dir, "request", "fresh"), "");
    expect(existsSync(box.request)).toBe(true);
    const early = updater(box, { now: () => NOW + START_WAIT_MS - 1 });
    expect((await early.status()).run?.outcome).toBe("requested");
    expect(existsSync(box.request)).toBe(true);
    const late = updater(box, { now: () => NOW + START_WAIT_MS });
    const status = await late.status();
    expect(status.run).toEqual({ outcome: "not-started", from: "0.1.150", at: NOW, id: "req-0001" });
    expect(readdirSync(join(box.dir, "request"))).toEqual([]);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ ended: { by: "withdrawn", outcome: "not-started", at: NOW + START_WAIT_MS }, recorded: true });
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).not.toHaveProperty("takenAt");
    expect(await late.updating()).toBe(false);
    expect(late.handoff()).toBe(false);
  });

  it("reads the outcome after the restart, from what the runner wrote, and keeps it", async () => {
    const box = host();
    await updater(box).request(admin);
    rmSync(box.request);
    box.finish(DONE_UPDATED);
    expect((await updater(box, { version: "0.1.151", now: () => NOW + 130_000 }).status()).run).toEqual({ outcome: "updated", from: "0.1.150", to: "0.1.151", at: NOW, id: expect.any(String) });
    box.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\n");
    expect((await updater(box, { version: "0.1.151", now: () => NOW + 131_000 }).status()).run).toMatchObject({ outcome: "updated" });
    const other = host();
    await updater(other).request(admin);
    rmSync(other.request);
    other.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\n");
    expect((await updater(other, { now: () => NOW + 130_000 }).status()).run).toMatchObject({ outcome: "rolled-back", to: "0.1.150" });
  });
});

const rowsOf = async (box: ReturnType<typeof host>) => {
  await flushAdminActivity(box.data);
  return readAdminActivityRange(box.data, { from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });
};
const breakLog = (box: ReturnType<typeof host>) => {
  rmSync(join(box.data, "admin-activity"), { recursive: true, force: true });
  writeFileSync(join(box.data, "admin-activity"), "not a folder");
};
const pendingFile = (box: ReturnType<typeof host>) => join(box.data, "server-update.json");
const readPendingFile = (box: ReturnType<typeof host>) => JSON.parse(readFileSync(pendingFile(box), "utf8")) as Record<string, any>;
/** The host takes the request file when it starts a run. */
const took = (box: ReturnType<typeof host>) => rmSync(box.request, { force: true });
const RUNNING = "run=4\nstate=running\nat=1800000001\nran=1800000001\n";
const DONE_UPDATED = "run=4\nstate=done\nresult=updated\nat=1800000120\nran=1800000001\n";

const secondsAgo = (seconds: number) => NOW / 1000 - seconds;
const runningSince = (seconds: number) => `run=4\nstate=running\nat=${secondsAgo(seconds)}\nran=${secondsAgo(seconds)}\n`;

describe("whether an update runs", () => {
  it("is true for a recent running host run with no request of ours", async () => {
    const box = host({ last: runningSince(1000) });
    expect(await updater(box).updating()).toBe(true);
  });

  it("is true for a running host run until the limit of its runner, and false after it, or when the host has no run file", async () => {
    const docker = host({ last: runningSince(3 * 3600) });
    expect(await updater(docker).updating()).toBe(true);
    expect(await updater(host({ last: runningSince(RUN_LIMIT_MS.docker / 1000) })).updating()).toBe(true);
    expect(await updater(host({ last: runningSince(RUN_LIMIT_MS.docker / 1000 + 1) })).updating()).toBe(false);
    const service = (seconds: number) => host({ runnerFile: SERVICE_RUNNER, last: runningSince(seconds) });
    expect(await updater(service(3600), { install: "npm", check: npmCheck }).updating()).toBe(true);
    expect(await updater(service(RUN_LIMIT_MS.service / 1000 + 1), { install: "npm", check: npmCheck }).updating()).toBe(false);
    expect(await updater(service(3 * 3600), { install: "npm", check: npmCheck }).updating()).toBe(false);
    const none = host();
    rmSync(join(none.dir, "status", "last"));
    expect(await updater(none).updating()).toBe(false);
  });

  it("is false for a done host run, true for an open request of ours, and throws when the host's run file can't be read", async () => {
    expect(await updater(host()).updating()).toBe(false);
    const asked = host();
    await updater(asked).request(admin);
    expect(await updater(asked).updating()).toBe(true);
    await expect(updater(host({ last: "garbled" })).updating()).rejects.toThrow();
  });
});

describe("the hand-off of an accepted update", () => {
  it("is true right after a request, in a fresh updater too, and with no time limit while the request is open", async () => {
    const box = host();
    let now = NOW;
    const asked = updater(box, { now: () => now });
    expect(asked.handoff()).toBe(false);
    expect((await asked.request(admin)).status).toBe(202);
    expect(asked.handoff()).toBe(true);
    expect(updater(box, { now: () => now }).handoff()).toBe(true);
    took(box);
    box.finish(RUNNING);
    now = NOW + 3 * 60 * 60_000;
    expect(asked.handoff()).toBe(true);
    expect(updater(box, { now: () => now }).handoff()).toBe(true);
  });

  it("is false once the request is ended and the host wrote a done run", async () => {
    const box = host();
    await updater(box).request(admin);
    took(box);
    box.finish(DONE_UPDATED);
    const later = updater(box, { now: () => NOW + 130_000 });
    expect(later.handoff()).toBe(false);
    expect(readPendingFile(box).ended).toMatchObject({ by: "host" });
  });

  it("is true, and does not throw, when the request file can't be read", async () => {
    const box = host();
    const asked = updater(box);
    await asked.request(admin);
    for (const text of ["not json", JSON.stringify({ at: "x" }), JSON.stringify({ at: NOW, baseline: 3, from: "0.1.150", ended: { at: NOW, by: "elsewhere", outcome: "updated" } })]) {
      writeFileSync(pendingFile(box), text);
      expect(asked.handoff(), text).toBe(true);
    }
  });

  it("falls back to the host's run when no request of ours is open", () => {
    expect(updater(host({ last: "garbled" })).handoff()).toBe(false);
    expect(updater(host({ last: runningSince(600) })).handoff()).toBe(true);
    expect(updater(host({ last: runningSince(RUN_LIMIT_MS.docker / 1000 + 1) })).handoff()).toBe(false);
    expect(updater(host({ runnerFile: SERVICE_RUNNER, last: runningSince(3 * 3600) }), { install: "npm", check: npmCheck }).handoff()).toBe(false);
    expect(updater(host({ runnerFile: SERVICE_RUNNER, last: runningSince(3600) }), { install: "npm", check: npmCheck }).handoff()).toBe(true);
    expect(updater(host()).handoff()).toBe(false);
  });
});

describe("a request the host took", () => {
  it("shows running and holds turns with no host run, past the wait for a start, and stores the time it was taken once", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    const first = updater(box, { now: () => NOW + 1000 });
    expect((await first.status()).run).toMatchObject({ outcome: "running", id: "req-0001" });
    expect(readPendingFile(box).takenAt).toBe(NOW + 1000);
    const later = updater(box, { now: () => NOW + 10 * START_WAIT_MS });
    expect((await later.status()).run).toMatchObject({ outcome: "running" });
    expect(readPendingFile(box).takenAt).toBe(NOW + 1000);
    expect(later.handoff()).toBe(true);
    expect(await later.updating()).toBe(true);
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });

  it("ends as run-limit, with a failed row, when the host wrote no run within the limit of a Docker runner", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    const taken = NOW + 1000;
    await updater(box, { now: () => taken }).status();
    expect((await updater(box, { now: () => taken + RUN_LIMIT_MS.docker }).status()).run?.outcome).toBe("running");
    expect((await updater(box, { now: () => taken + RUN_LIMIT_MS.service + 1 }).status()).run?.outcome).toBe("running");
    const limit = updater(box, { now: () => taken + RUN_LIMIT_MS.docker + 1 });
    expect((await limit.status()).run).toMatchObject({ outcome: "not-changed", reason: "failed", id: "req-0001" });
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "run-limit" }, recorded: true });
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.after])).toEqual([
      ["update.server", "req-0001", undefined],
      ["update.server-failed", "req-0001", { outcome: "not-changed", reason: "failed", ended: "run-limit" }],
    ]);
    expect(limit.handoff()).toBe(false);
  });

  it("ends as run-limit with a done row when the version changed", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    await updater(box, { now: () => NOW + 1000 }).status();
    const limit = updater(box, { version: "0.1.151", now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 });
    expect((await limit.status()).run).toMatchObject({ outcome: "updated", to: "0.1.151" });
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-done", after: { outcome: "updated", ended: "run-limit" } });
  });

  it("uses the two hour limit of a service runner", async () => {
    const box = host({ runnerFile: SERVICE_RUNNER });
    const options = { install: "npm" as const, check: npmCheck };
    await updater(box, options).request(admin, { id: "req-0001" });
    took(box);
    const taken = NOW + 1000;
    await updater(box, { ...options, now: () => taken }).status();
    expect((await updater(box, { ...options, now: () => taken + RUN_LIMIT_MS.service }).status()).run?.outcome).toBe("running");
    expect((await updater(box, { ...options, now: () => taken + RUN_LIMIT_MS.service + 1 }).status()).run).toMatchObject({ outcome: "not-changed", reason: "failed" });
    expect(readPendingFile(box).ended).toMatchObject({ by: "run-limit" });
  });

  it("holds while the host runs a run after the baseline, until the host writes done", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(RUNNING);
    const running = updater(box, { now: () => NOW + 3 * 60 * 60_000 });
    expect((await running.status()).run?.outcome).toBe("running");
    expect(running.handoff()).toBe(true);
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
    box.finish(DONE_UPDATED);
    const done = updater(box, { version: "0.1.151", now: () => NOW + 3 * 60 * 60_000 });
    expect((await done.status()).run).toMatchObject({ outcome: "updated" });
    expect(done.handoff()).toBe(false);
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-done", after: { ended: "host" } });
  });

  it("ends as run-limit when the running run is older than the limit", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(RUNNING);
    const runAt = NOW + 1000;
    expect((await updater(box, { now: () => runAt + RUN_LIMIT_MS.docker }).status()).run?.outcome).toBe("running");
    expect((await updater(box, { now: () => runAt + RUN_LIMIT_MS.docker + 1 }).status()).run).toMatchObject({ outcome: "not-changed", reason: "failed" });
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", after: { ended: "run-limit" } });
  });

  it("does not end a request whose file is still there, even when the host reports a done run after the baseline", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    box.finish(DONE_UPDATED);
    const waiting = updater(box, { now: () => NOW + 60_000 });
    expect((await waiting.status()).run).toMatchObject({ outcome: "requested" });
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    expect(waiting.handoff()).toBe(true);
  });

  it("moves its run baseline past a run the host reports while the request file waits, and ends only on a later run", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    expect(readPendingFile(box).baseline).toBe(3);
    box.finish("run=4\nstate=done\nresult=updated\nat=1800000010\nran=1800000010\n");
    expect((await updater(box, { now: () => NOW + 60_000 }).status()).run?.outcome).toBe("requested");
    expect(readPendingFile(box)).toMatchObject({ baseline: 4 });
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    took(box);
    const alone = updater(box, { version: "0.1.151", now: () => NOW + 70_000 });
    expect((await alone.status()).run?.outcome).toBe("running");
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    expect(alone.handoff()).toBe(true);
    box.finish("run=5\nstate=done\nresult=updated\nat=1800000080\nran=1800000080\n");
    expect((await alone.status()).run).toMatchObject({ outcome: "updated", to: "0.1.151" });
    expect(readPendingFile(box)).toMatchObject({ baseline: 4, ended: { by: "host" }, recorded: true });
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0001"], ["update.server-done", "req-0001"]]);
  });

  it("ends a request of a version that kept no id and no time of taking as not started, with no rows", async () => {
    const box = host();
    writeFileSync(pendingFile(box), JSON.stringify({ at: NOW - 2 * 3600_000, baseline: 3, from: "0.1.150" }));
    const old = updater(box);
    expect((await old.status()).run).toBeUndefined();
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "legacy", outcome: "not-started", at: NOW - 2 * 3600_000 }, recorded: true });
    expect(await rowsOf(box)).toHaveLength(0);
    expect(old.handoff()).toBe(false);

    const recent = host();
    writeFileSync(pendingFile(recent), JSON.stringify({ at: NOW - 60_000, baseline: 3, from: "0.1.150" }));
    expect((await updater(recent).status()).run).toEqual({ outcome: "not-started", from: "0.1.150", at: NOW - 60_000 });
    expect(await rowsOf(recent)).toHaveLength(0);
  });

  it("writes the end rows of an open request on a timer, with no one asking", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const box = host();
      const asked = updater(box);
      await asked.request(admin, { id: "req-0001" });
      took(box);
      box.finish(DONE_UPDATED);
      expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(async () => expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server", "update.server-done"]));
      expect((await rowsOf(box)).at(-1)).toMatchObject({ target: { id: "req-0001" }, after: { outcome: "unchanged", ended: "host" } });
      await vi.waitFor(() => {
        expect(readPendingFile(box)).toMatchObject({ ended: { by: "host" }, recorded: true });
        expect(vi.getTimerCount()).toBe(0);
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the activity rows of a request", () => {
  it("writes one request row with the request id and the actor", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    expect(await rowsOf(box)).toEqual([
      expect.objectContaining({ action: "update.server", target: { kind: "server", id: "req-0001", name: "0.1.150 → 0.1.151" }, actor: admin }),
    ]);
  });

  it("writes the end row once, marks the request file, and writes nothing more for a second status or a new updater", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(DONE_UPDATED);
    const later = { version: "0.1.151", now: () => NOW + 130_000 };
    await updater(box, later).status();
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.after])).toEqual([
      ["update.server", "req-0001", undefined],
      ["update.server-done", "req-0001", { outcome: "updated", ended: "host" }],
    ]);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ id: "req-0001", recorded: true });
    const again = updater(box, later);
    await again.status();
    await again.status();
    await updater(box, later).status();
    expect(await rowsOf(box)).toHaveLength(2);
  });

  it("writes a failed row for a rolled-back update", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\n");
    await updater(box, { now: () => NOW + 130_000 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", target: { id: "req-0001" }, after: { outcome: "rolled-back", ended: "host" } });
  });

  it("writes a failed row with a reason when the host did not change anything", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish("run=4\nstate=done\nresult=refused\nat=1800000030\nran=1800000000\n");
    await updater(box, { now: () => NOW + 60_000 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", after: { outcome: "not-changed", reason: "refused", ended: "host" } });
  });

  it("writes a failed row when the host never took the request", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    await updater(box, { now: () => NOW + START_WAIT_MS + 1 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", target: { id: "req-0001" }, after: { outcome: "not-started", ended: "withdrawn" } });
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ recorded: true });
  });

  it("writes no second end row when a crash came between the row and the mark", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    await recordAdminAction(box.data, { category: "config", action: "update.server-done", target: { kind: "server", id: "req-0001" }, actor: admin });
    took(box);
    box.finish(DONE_UPDATED);
    await updater(box, { version: "0.1.151", now: () => NOW + 130_000 }).status();
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server", "update.server-done"]);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ recorded: true });
  });

  it("writes the missing request row as well as the end row", async () => {
    const box = host();
    writeFileSync(pendingFile(box), JSON.stringify({ at: NOW, baseline: 3, from: "0.1.150", id: "req-0001", actor: admin }));
    box.finish(DONE_UPDATED);
    await updater(box, { version: "0.1.151", now: () => NOW + 130_000 }).status();
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.actor])).toEqual([
      ["update.server", "req-0001", admin],
      ["update.server-done", "req-0001", admin],
    ]);
  });

  it("writes nothing for a request that is still going", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(RUNNING);
    await updater(box, { now: () => NOW + 2000 }).status();
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8")).recorded).toBeUndefined();
  });

  it("answers 500 unwritable, and leaves no host request and no request file, when the log can't be written", async () => {
    const box = host();
    breakLog(box);
    expect(await updater(box).request(admin, { id: "req-0001" })).toMatchObject({ status: 500, body: { code: "unwritable" } });
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(pendingFile(box))).toBe(false);
  });

  it("answers 500 unrecorded, and writes no host request, while the end of the last request can't be recorded", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(DONE_UPDATED);
    breakLog(box);
    const later = { now: () => NOW + REQUEST_GAP_MS + 1 };
    expect(await updater(box, later).request(admin, { id: "req-0002" })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect(existsSync(box.request)).toBe(false);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ id: "req-0001" });
  });

  it("answers 500 unwritable, ends the request as unsent and records one failed row when the host request can't be written", async () => {
    const box = host({ last: "run=3\nstate=done\nresult=updated\nat=1700000000\nran=0\nversion=0.1.149\n" });
    mkdirSync(join(box.dir, "request", "fresh"));
    expect(await updater(box).request(admin, { id: "req-0001" })).toMatchObject({ status: 500, body: { code: "unwritable" } });
    expect(existsSync(box.request)).toBe(false);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ id: "req-0001", ended: { by: "unsent", outcome: "not-changed", reason: "failed" }, recorded: true });
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.after])).toEqual([
      ["update.server", "req-0001", undefined],
      ["update.server-failed", "req-0001", { outcome: "not-changed", reason: "failed", ended: "unsent" }],
    ]);
    rmSync(join(box.dir, "request", "fresh"), { recursive: true });
    const again = await updater(box).request(admin, { id: "req-0002" });
    expect(again.status).toBe(202);
    expect(again.status).not.toBe(429);
  });
});

describe("the order of the refusals of a request", () => {
  async function unrecordedEnd() {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(DONE_UPDATED);
    breakLog(box);
    return box;
  }
  const later = { now: () => NOW + REQUEST_GAP_MS + 1 };

  it("puts a lifecycle hold before the refusal for an end that is not recorded", async () => {
    const box = await unrecordedEnd();
    const held = updater(box, { ...later, lifecycle: { hold: async () => "moving", exclusive: (work) => work() } });
    expect(await held.request(admin, { id: "req-0002" })).toMatchObject({ status: 409, body: { code: "moving" } });
    expect(await updater(box, later).request(admin, { id: "req-0002" })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
  });

  it("puts the refusal for an end that is not recorded before the turn count", async () => {
    const box = await unrecordedEnd();
    expect(await updater(box, { ...later, turns: 1 }).request(admin, { id: "req-0002" })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect(await updater(box, { ...later, turns: 1 }).request(admin, { id: "req-0002", interrupt: true })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
  });
});

describe("the turn count of an update request", () => {
  it("is read again at the request, not taken from the status read before it", async () => {
    const box = host();
    let reads = 0;
    const guarded = createServerUpdater({
      dir: box.dir, dataDir: box.data, install: "docker", version: "0.1.150", check: async () => available, now: () => NOW,
      activeTurns: () => (reads++ === 0 ? 0 : 1), lifecycle: idleLifecycle(),
    });
    expect(await guarded.request(admin)).toMatchObject({ status: 409, body: { code: "working" } });
    expect(existsSync(box.request)).toBe(false);
    expect(await rowsOf(box)).toHaveLength(0);
  });

  it("stops one turn without consent, lets it through with consent, and refuses a count that is not a number", async () => {
    const box = host();
    expect(await updater(box, { turns: 1 }).request(admin)).toMatchObject({ status: 409, body: { code: "working" } });
    expect((await updater(box, { turns: 1 }).request(admin, { interrupt: true })).status).toBe(202);
    expect(await updater(host(), { turns: Number.NaN }).request(admin, { interrupt: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
  });
});

describe("who may press it", () => {
  const session = (scopes: string[]) => ({ kind: "session", session: {}, via: "cookie", scopes }) as unknown as RequestAuth;

  it("an admin's session; never a member, a bot's shell or anything else on loopback", () => {
    expect(mayUpdateServer(session(["admin", "client"]))).toBe(true);
    expect(mayUpdateServer(session(["client"]))).toBe(false);
    expect(mayUpdateServer({ kind: "loopback", scopes: ["admin", "client"] })).toBe(false);
    expect(mayUpdateServer({ kind: "loopback", scopes: ["client"], trust: "service" })).toBe(false);
  });

  it("is an admin route for the central check: a member's session never reaches it", () => {
    expect(requiredScope("GET", "/api/updates/server")).toBe("admin");
    expect(requiredScope("POST", "/api/updates/server")).toBe("admin");
  });
});

describe("taking a request back", () => {
  it("takes the request file and the fresh file away with one rename, and leaves nothing aside", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-withdraw-"));
    writeFileSync(join(folder, "request"), "x\n");
    writeFileSync(join(folder, "fresh"), "");
    expect(withdrawRequest(join(folder, "request"))).toBe(true);
    expect(readdirSync(folder)).toEqual([]);
    rmSync(folder, { recursive: true, force: true });
  });

  it("answers false when the file is gone, because the host took it", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-withdraw-"));
    expect(withdrawRequest(join(folder, "request"))).toBe(false);
    rmSync(folder, { recursive: true, force: true });
  });
});

