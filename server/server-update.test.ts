import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { flushAdminActivity, readAdminActivityRange, recordAdminAction } from "./admin-activity.ts";
import { createServerLifecycle } from "./server-lifecycle.ts";
import type { RequestAuth } from "./request-auth.ts";
import { requiredScope } from "./request-auth.ts";
import { mayUpdateServer } from "./routes/update-check.ts";
import {
  createServerUpdater, parseRun, parseRunner, readHostFacts, REQUEST_GAP_MS, runOf, serverUpdateStatus, serviceRunnerSetup, START_WAIT_MS, UPDATE_HANDOFF_MS,
  type HostFacts, type PendingUpdate,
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

function updater(box: ReturnType<typeof host>, options: { version?: string; check?: UpdateCheck; now?: () => number; turns?: number; install?: "docker" | "npm"; startedAt?: number } = {}) {
  return createServerUpdater({
    dir: box.dir, dataDir: box.data, install: options.install ?? "docker", version: options.version ?? "0.1.150",
    check: async () => options.check ?? available, activeTurns: () => options.turns ?? 0, now: options.now ?? (() => NOW),
    ...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }), lifecycle: idleLifecycle(),
  });
}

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

  it("follows one request from asked to its outcome, by the runner's run number", () => {
    const pending: PendingUpdate = { at: NOW, baseline: 3, from: "0.1.150" };
    expect(runOf(pending, runner.last, "0.1.150", NOW + 1000)).toEqual({ outcome: "requested", from: "0.1.150", at: NOW });
    expect(runOf(pending, { run: 4, state: "running", at: NOW + 2000 }, "0.1.150", NOW + 3000)?.outcome).toBe("running");
    expect(runOf(pending, { run: 4, state: "done", result: "updated", at: NOW + 60_000 }, "0.1.151", NOW + 61_000)).toEqual({ outcome: "updated", from: "0.1.150", to: "0.1.151", at: NOW });
    expect(runOf(pending, { run: 4, state: "done", result: "updated", at: NOW + 60_000 }, "0.1.150", NOW + 61_000)?.outcome).toBe("unchanged");
    expect(runOf(pending, { run: 4, state: "done", result: "rolled-back", at: NOW + 60_000 }, "0.1.150", NOW + 61_000)).toMatchObject({ outcome: "rolled-back", to: "0.1.150" });
    expect(runOf(pending, { run: 4, state: "done", result: "rollback-failed", at: NOW + 60_000 }, "0.1.150", NOW + 61_000)?.outcome).toBe("rollback-failed");
    expect(runOf(pending, { run: 4, state: "done", result: "too-soon", at: NOW + 60_000 }, "0.1.150", NOW + 61_000)).toMatchObject({ outcome: "not-changed", reason: "too-soon" });
    expect(runOf(pending, { run: 4, state: "done", result: "not-retried", at: NOW + 60_000, version: "0.1.151" }, "0.1.150", NOW + 61_000)).toMatchObject({ outcome: "not-changed", reason: "not-retried", target: "0.1.151" });
    expect(runOf(pending, runner.last, "0.1.150", NOW + START_WAIT_MS + 1)?.outcome).toBe("not-started");
    // A run cut off (a reboot) is not "updating" for ever; an old outcome is not shown for ever.
    expect(runOf(pending, { run: 4, state: "running", at: NOW }, "0.1.150", NOW + 3 * 60 * 60_000)).toMatchObject({ outcome: "not-changed", reason: "failed" });
    expect(runOf(pending, { run: 4, state: "done", result: "updated", at: NOW }, "0.1.151", NOW + 2 * 60 * 60_000)).toBeUndefined();
    expect(runOf(null, runner.last, "0.1.150", NOW)).toBeUndefined();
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
    box.finish("run=4\nstate=running\nat=1800000001\nran=1800000001\n");
    expect(await updater(box, { now: () => NOW + 3 * START_WAIT_MS }).updating()).toBe(true);
    box.finish("run=4\nstate=done\nresult=updated\nat=1800000120\nran=1800000001\n");
    expect(await updater(box, { now: () => NOW + 130_000 }).updating()).toBe(false);
    writeFileSync(join(box.data, "server-update.json"), "not json");
    await expect(updater(box).updating()).rejects.toThrow();
    writeFileSync(join(box.data, "server-update.json"), JSON.stringify({ at: "x" }));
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
    await updater(box).request(admin);
    expect(existsSync(box.request)).toBe(true);
    const status = await updater(box, { now: () => NOW + START_WAIT_MS + 1 }).status();
    expect(status.run?.outcome).toBe("not-started");
    expect(existsSync(box.request)).toBe(false);
  });

  it("reads the outcome after the restart, from what the runner wrote", async () => {
    const box = host();
    await updater(box).request(admin);
    box.finish("run=4\nstate=done\nresult=updated\nat=1800000120\nran=1800000001\n");
    expect((await updater(box, { version: "0.1.151", now: () => NOW + 130_000 }).status()).run).toEqual({ outcome: "updated", from: "0.1.150", to: "0.1.151", at: NOW, id: expect.any(String) });
    box.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\n");
    expect((await updater(box, { now: () => NOW + 130_000 }).status()).run).toMatchObject({ outcome: "rolled-back", to: "0.1.150" });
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
const RUNNING = "run=4\nstate=running\nat=1800000001\nran=1800000001\n";
const DONE_UPDATED = "run=4\nstate=done\nresult=updated\nat=1800000120\nran=1800000001\n";

describe("whether an update runs", () => {
  it("is true for a recent running host run with no request of ours", async () => {
    const box = host({ last: "run=4\nstate=running\nat=1799999000\nran=1799999000\n" });
    expect(await updater(box).updating()).toBe(true);
  });

  it("is false for a running host run older than two hours, and when the host has no run file", async () => {
    const old = host({ last: "run=4\nstate=running\nat=1799990000\nran=1799990000\n" });
    expect(await updater(old).updating()).toBe(false);
    const none = host();
    rmSync(join(none.dir, "status", "last"));
    expect(await updater(none).updating()).toBe(false);
  });

  it("throws when the host's run file can't be read", async () => {
    const box = host({ last: "garbled" });
    await expect(updater(box).updating()).rejects.toThrow();
  });
});

describe("the hand-off of an accepted update", () => {
  it("is true right after a request, and while the host runs, for fifteen minutes", async () => {
    const box = host();
    let now = NOW;
    const asked = updater(box, { startedAt: NOW - 1000, now: () => now });
    expect(asked.handoff()).toBe(false);
    expect((await asked.request(admin)).status).toBe(202);
    expect(asked.handoff()).toBe(true);
    box.finish(RUNNING);
    now = NOW + UPDATE_HANDOFF_MS - 1000;
    expect(asked.handoff()).toBe(true);
    now = NOW + UPDATE_HANDOFF_MS + 1;
    expect(asked.handoff()).toBe(false);
  });

  it("is false for a request of an earlier process", async () => {
    const box = host();
    await updater(box, { startedAt: NOW - 1000 }).request(admin);
    expect(updater(box, { startedAt: NOW + 1000 }).handoff()).toBe(false);
  });

  it("is false once the host wrote a done run", async () => {
    const box = host();
    const asked = updater(box, { startedAt: NOW - 1000, now: () => NOW + 130_000 });
    await updater(box, { startedAt: NOW - 1000 }).request(admin);
    box.finish(DONE_UPDATED);
    expect(asked.handoff()).toBe(false);
  });

  it("is false, and does not throw, when the request file can't be read", async () => {
    const box = host();
    const asked = updater(box, { startedAt: NOW - 1000 });
    await asked.request(admin);
    writeFileSync(pendingFile(box), "not json");
    expect(asked.handoff()).toBe(false);
    writeFileSync(pendingFile(box), JSON.stringify({ at: "x" }));
    expect(asked.handoff()).toBe(false);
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
    box.finish(DONE_UPDATED);
    const later = { version: "0.1.151", now: () => NOW + 130_000 };
    await updater(box, later).status();
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.after])).toEqual([
      ["update.server", "req-0001", undefined],
      ["update.server-done", "req-0001", { outcome: "updated" }],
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
    box.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\n");
    await updater(box, { now: () => NOW + 130_000 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", target: { id: "req-0001" }, after: { outcome: "rolled-back" } });
  });

  it("writes a failed row with a reason when the host did not change anything", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    box.finish("run=4\nstate=done\nresult=refused\nat=1800000030\nran=1800000000\n");
    await updater(box, { now: () => NOW + 60_000 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", after: { outcome: "not-changed", reason: "refused" } });
  });

  it("writes a failed row when the host never took the request", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    await updater(box, { now: () => NOW + START_WAIT_MS + 1 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", target: { id: "req-0001" }, after: { outcome: "not-started" } });
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ recorded: true });
  });

  it("writes no second end row when a crash came between the row and the mark", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    await recordAdminAction(box.data, { category: "config", action: "update.server-done", target: { kind: "server", id: "req-0001" }, actor: admin });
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
    rmSync(box.request, { force: true });
    box.finish(DONE_UPDATED);
    breakLog(box);
    const later = { now: () => NOW + REQUEST_GAP_MS + 1 };
    expect(await updater(box, later).request(admin, { id: "req-0002" })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect(existsSync(box.request)).toBe(false);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ id: "req-0001" });
  });

  it("answers 500 unwritable, keeps the request file as unsent and records one failed row when the host request can't be written", async () => {
    const box = host({ last: "run=3\nstate=done\nresult=updated\nat=1700000000\nran=0\nversion=0.1.149\n" });
    mkdirSync(join(box.dir, "request", "fresh"));
    expect(await updater(box).request(admin, { id: "req-0001" })).toMatchObject({ status: 500, body: { code: "unwritable" } });
    expect(existsSync(box.request)).toBe(false);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ id: "req-0001", unsent: true, recorded: true });
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.after])).toEqual([
      ["update.server", "req-0001", undefined],
      ["update.server-failed", "req-0001", { outcome: "not-changed", reason: "failed" }],
    ]);
    rmSync(join(box.dir, "request", "fresh"), { recursive: true });
    expect((await updater(box).request(admin, { id: "req-0002" })).status).toBe(202);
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
