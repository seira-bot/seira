import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const leftover = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isRequest = (path: unknown) => String(path).endsWith("/request/request");
  return {
    ...real,
    writeFileSync: (path: never, data: never, options: never) => {
      if (leftover.on && isRequest(path)) {
        real.writeFileSync(path, "req-", options);
        throw new Error("disk full");
      }
      return real.writeFileSync(path, data, options);
    },
    rmSync: (path: never, options: never) => (leftover.on && isRequest(path) ? undefined : real.rmSync(path, options)),
  };
});

import { flushAdminActivity, readAdminActivityRange, recordAdminAction } from "./admin-activity.ts";
import { createServerLifecycle, type ServerLifecycle } from "./server-lifecycle.ts";
import type { RequestAuth } from "./request-auth.ts";
import { requiredScope } from "./request-auth.ts";
import { mayUpdateServer } from "./routes/update-check.ts";
import {
  CONFIRM_AFTER_MS, CONFIRM_GAP_MS, createServerUpdater, dockerRunnerSetup, endOf, uncertainOf, parseRun, parseRunner, readHostFacts, REQUEST_GAP_MS, RUN_LIMIT_MS, runLimitOf, runOf, serverUpdateStatus, serviceRunnerSetup, START_WAIT_MS, withdrawRequest,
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
/** What the app shows to install the button in the installer's folder of a server on 0.1.150. */
const INSTALLER_SETUP = "cd /opt/seira && if grep -qF -- '--take-scripts)' update.sh; then sudo ./update.sh --take-scripts; fi"
  + " && (grep -q -- --keep-settings update-runner.sh"
  + " || (sudo curl -fsSLo update.sh.new https://raw.githubusercontent.com/seira-bot/seira/v0.1.150/deploy/update.sh"
  + " && sudo curl -fsSLo update-runner.sh.new https://raw.githubusercontent.com/seira-bot/seira/v0.1.150/deploy/update-runner.sh"
  + " && grep -q -- --keep-settings update-runner.sh.new && sudo bash update.sh.new --take-scripts"
  + " && sudo chmod 755 update.sh.new update-runner.sh.new && sudo mv update.sh.new update.sh && sudo mv update-runner.sh.new update-runner.sh))"
  + " && sudo ./update-runner.sh --install --keep-settings";
const runner: HostFacts = { runner: { layout: "installer", dir: "/opt/seira", held: false, release: true, ops: true }, writable: true, last: { run: 3, state: "done", result: "updated", at: NOW - 86_400_000 } };

/** The two folders the installer's compose.yaml gives the server, as the runner leaves them, and a data folder. */
function host(options: { runnerFile?: string | null; last?: string; writable?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "seira-server-update-"));
  dirs.push(root);
  const dir = join(root, "seira-update");
  const data = join(root, "data");
  mkdirSync(join(dir, "request"), { recursive: true });
  mkdirSync(join(dir, "status"), { recursive: true });
  mkdirSync(data);
  if (options.runnerFile !== null) writeFileSync(join(dir, "status", "runner"), options.runnerFile ?? "layout=installer\ndir=/opt/seira\nheld=no\nops=yes\nprobe=yes\n");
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
    check: async () => options.check ?? available, activeTurns: () => options.turns ?? 0, now: options.now ?? (() => NOW), probeWaitMs: 0,
    lifecycle: options.lifecycle ?? idleLifecycle(),
  });
}

const SERVICE_RUNNER = "layout=service\ndir=/home/user/.local\nheld=no\nrelease=yes\nunit=seira\nops=yes\nprobe=yes\n";
const npmCheck: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };

const admin = { kind: "session", sessionId: "s1", label: "Laptop", email: "owner@example.test" } as const;

describe("what the host's runner wrote", () => {
  it("reads only the fields it knows, in the shapes it expects", () => {
    expect(parseRunner("layout=installer\ndir=/opt/seira\nheld=no\nrelease=yes\n")).toEqual({ layout: "installer", dir: "/opt/seira", held: false, release: true, ops: false, probe: false });
    expect(parseRunner("layout=compose\ndir=/srv/Seira/deploy\nheld=yes\nrelease=no\n")).toEqual({ layout: "compose", dir: "/srv/Seira/deploy", held: true, release: false, ops: false, probe: false });
    expect(parseRunner("layout=installer\ndir=/opt/seira\nheld=no\nrelease=unknown\n")).toMatchObject({ release: true });
    expect(parseRunner("layout=service\ndir=/home/user/.local\nheld=no\nrelease=yes\nunit=seira-two\n")).toEqual({ layout: "service", dir: "/home/user/.local", held: false, release: true, ops: false, probe: false, unit: "seira-two" });
    expect(parseRunner("layout=installer\ndir=/opt/seira\nops=yes\n")).toMatchObject({ ops: true });
    expect(parseRunner("layout=service\ndir=/opt/seira\nops=yes\nclone=yes\n")).toMatchObject({ clone: true });
    expect(parseRunner("layout=installer\ndir=/opt/seira\nops=yes\nclone=no\n")).not.toHaveProperty("clone");
    expect(parseRunner("layout=installer\ndir=/opt/seira\nops=maybe\n")).toMatchObject({ ops: false });
    expect(parseRun("run=4\nstate=done\nresult=updated\nat=1\nop=req-0001\n")).toMatchObject({ op: "req-0001" });
    for (const op of ["short", "x".repeat(65), "bad id!!!!", "a;b;c;d;e;f"]) expect(parseRun(`run=4\nstate=done\nresult=updated\nat=1\nop=${op}\n`), op).not.toHaveProperty("op");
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
    const box = host({ runnerFile: SERVICE_RUNNER });
    const npm: UpdateCheck = { ...available, install: "npm", command: "npm install -g @seira-bot/seira@0.1.151", restart: true };
    const answer = await updater(box, { install: "npm", check: npm }).request(admin, { id: "req-0001" });
    expect(answer.status).toBe(202);
    expect(existsSync(box.request)).toBe(true);
    const refused = await updater(host({ runnerFile: "layout=installer\ndir=/opt/seira\nheld=no\nops=yes\n" }), { install: "npm", check: npm }).request(admin, { id: "req-0001" });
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
      logs: "cd /opt/seira && sudo docker compose logs --tail 50 seira", setup: INSTALLER_SETUP,
    });
    expect(status({ facts: { ...runner, runner: { ...runner.runner!, held: true } } }).mode).toBe("held");
  });

  it("checks for an unfinished update and a refresh left due first, keeps a folder's current scripts, has the installer's folder take the server's own version for an earlier runner, and has a checkout with an earlier runner pull first", () => {
    expect(dockerRunnerSetup("/opt/seira", "installer", "0.1.150")).toBe(INSTALLER_SETUP);
    const checkout: HostFacts = { ...runner, runner: { ...runner.runner!, layout: "compose", dir: "/srv/Seira/deploy" } };
    expect(status({ facts: checkout }).setup).toBe("cd /srv/Seira/deploy && (grep -q -- --keep-settings update-runner.sh || git pull) && sudo ./update.sh --take-scripts && sudo ./update-runner.sh --install --keep-settings");
    expect(status({ facts: { ...checkout, runner: { ...checkout.runner!, ops: false } } })).toMatchObject({ why: "old-runner", setup: "cd /srv/Seira/deploy && (grep -q -- --keep-settings update-runner.sh || git pull) && sudo ./update.sh --take-scripts && sudo ./update-runner.sh --install --keep-settings" });
    expect(status({ facts: { ...runner, runner: { ...runner.runner!, ops: false } } })).toMatchObject({ mode: "command", why: "old-runner", command: "cd /opt/seira && sudo ./update.sh", setup: INSTALLER_SETUP });
    for (const version of ["0.1.150-dev", "main", "0.1.150; rm -rf /"]) expect(dockerRunnerSetup("/opt/seira", "installer", version), version).toBe("cd /opt/seira && if grep -qF -- '--take-scripts)' update.sh; then sudo ./update.sh --take-scripts; fi && sudo ./update-runner.sh --install --keep-settings");
  });

  it("offers the button on an npm install whose host has the service runner, and never crosses the two layouts", () => {
    const service: HostFacts = { ...runner, runner: { layout: "service", dir: "/home/user/.local", held: false, release: true, ops: true, unit: "seira" } };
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
    const service: HostFacts = { ...runner, runner: { layout: "service", dir: "/opt/seira-npm", held: false, release: true, ops: true, unit: "seira" } };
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
    const service: HostFacts = { ...runner, runner: { layout: "service", dir: "/opt/seira-npm", held: false, release: true, ops: true, unit: "seira" } };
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
  const done = (patch: Partial<HostRun> = {}): HostRun => ({ run: 4, state: "done", result: "updated", at: NOW + 60_000, op: "req-0001", ...patch });
  const LIMIT = RUN_LIMIT_MS.docker;
  const end = (last: HostRun | null, over: { pending?: PendingUpdate; waiting?: boolean; version?: string } = {}) =>
    endOf(over.pending ?? pending, last, over.waiting ?? false, over.version ?? "0.1.150");
  const uncertain = (last: HostRun | null, over: { pending?: PendingUpdate; waiting?: boolean; limit?: number; now?: number } = {}) =>
    uncertainOf(over.pending ?? pending, last, over.waiting ?? false, over.limit ?? LIMIT, over.now ?? NOW + 61_000);

  it("has a limit for each runner layout, and the longer one when the layout is unknown", () => {
    expect(RUN_LIMIT_MS).toEqual({ docker: 4 * 60 * 60_000 + 5 * 60_000, service: 2 * 60 * 60_000 + 5 * 60_000 });
    expect(runLimitOf({ layout: "service", dir: "/x", held: false, release: true, ops: true })).toBe(RUN_LIMIT_MS.service);
    expect(runLimitOf({ layout: "installer", dir: "/x", held: false, release: true, ops: true })).toBe(RUN_LIMIT_MS.docker);
    expect(runLimitOf({ layout: "compose", dir: "/x", held: false, release: true, ops: true })).toBe(RUN_LIMIT_MS.docker);
    expect(runLimitOf(null)).toBe(RUN_LIMIT_MS.docker);
  });

  it("is never decided while the request file is still there, whatever run the host reports", () => {
    expect(end(done(), { waiting: true })).toBeNull();
    expect(uncertain(null, { waiting: true, now: NOW + 10 * LIMIT })).toBe(false);
  });

  it("takes the host's outcome only from a done report that carries the id of this request", () => {
    expect(end(done(), { version: "0.1.151" })).toEqual({ by: "host", outcome: "updated", to: "0.1.151" });
    expect(end(done())).toEqual({ by: "host", outcome: "unchanged", to: "0.1.150" });
    expect(end(done({ result: "rolled-back" }))).toMatchObject({ by: "host", outcome: "rolled-back" });
    expect(end(done({ result: "rollback-failed" }))).toMatchObject({ by: "host", outcome: "rollback-failed" });
    expect(end(done({ result: "too-soon" }))).toMatchObject({ by: "host", outcome: "not-changed", reason: "too-soon" });
    expect(end(done({ result: "not-retried", version: "0.1.151", detail: "/opt root:staff 775" }))).toEqual({
      by: "host", outcome: "not-changed", reason: "not-retried", to: "0.1.150", target: "0.1.151", detail: "/opt root:staff 775",
    });
  });

  it("ignores a report with the wrong id, an old id, no id, or a state that is not done", () => {
    expect(end(done({ op: "req-0000" }))).toBeNull();
    expect(end(done({ op: undefined }))).toBeNull();
    expect(end(done({ run: 2, op: "req-0000" }))).toBeNull();
    expect(end({ run: 4, state: "running", at: NOW, op: "req-0001" })).toBeNull();
    expect(end(null)).toBeNull();
  });

  it("is uncertain, never a success, when the host took the request and no report of its id came within the limit", () => {
    const running: HostRun = { run: 4, state: "running", at: NOW + 5 * 60 * 60_000, op: "req-0001" };
    expect(uncertain(running, { now: running.at + LIMIT })).toBe(false);
    expect(uncertain(running, { now: running.at + LIMIT + 1 })).toBe(true);
    expect(end(running)).toBeNull();
    expect(uncertain(running, { now: running.at + 1000, limit: 500 })).toBe(true);
    expect(uncertain(null, { now: pending.takenAt! + LIMIT })).toBe(false);
    expect(uncertain(null, { now: pending.takenAt! + LIMIT + 1 })).toBe(true);
    expect(uncertain(null, { now: pending.takenAt! + RUN_LIMIT_MS.service + 1, limit: RUN_LIMIT_MS.service })).toBe(true);
    // A run of another request does not move the start of this one.
    expect(uncertain({ ...running, op: "req-0000" }, { now: pending.takenAt! + LIMIT + 1 })).toBe(true);
    expect(uncertain({ ...running, op: "req-0000" }, { now: pending.takenAt! + 1000 })).toBe(false);
  });

  it("ends a request of a version that kept no id on the first done report after its baseline, and holds it as uncertain until then", () => {
    const legacy: PendingUpdate = { at: NOW, baseline: 3, from: "0.1.150" };
    const report = done({ op: undefined, version: "0.1.151" });
    expect(end(report, { pending: legacy, version: "0.1.151" })).toEqual({ by: "host", outcome: "updated", to: "0.1.151", target: "0.1.151" });
    expect(end(report, { pending: legacy, waiting: true })).toBeNull();
    expect(end({ ...report, run: 3 }, { pending: legacy })).toBeNull();
    expect(end({ run: 4, state: "running", at: NOW }, { pending: legacy })).toBeNull();
    expect(end(null, { pending: legacy })).toBeNull();
    expect(uncertain(null, { pending: legacy })).toBe(true);
    expect(uncertain(null, { pending: legacy, waiting: true })).toBe(false);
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
    expect(JSON.parse(readFileSync(join(box.data, "server-update.json"), "utf8"))).toEqual({ at: NOW, baseline: 3, from: "0.1.150", target: "0.1.151", id: expect.any(String), actor: admin });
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

  it("says whether an update asked from here is under way, and says it is when it can't tell", async () => {
    const box = host();
    expect(await updater(box).updating()).toBe(false);
    await updater(box).request(admin, { id: "req-0001" });
    expect(await updater(box).updating()).toBe(true);
    rmSync(box.request);
    box.finish(DONE_UPDATED);
    const ended = updater(box, { version: "0.1.151", now: () => NOW + 130_000 });
    await ended.status();
    expect(await ended.updating()).toBe(false);
    writeFileSync(join(box.data, "server-update.json"), "not json");
    expect(await updater(box).updating()).toBe(true);
    writeFileSync(join(box.data, "server-update.json"), JSON.stringify({ at: "x" }));
    expect(await updater(box).updating()).toBe(true);
    writeFileSync(join(box.data, "server-update.json"), JSON.stringify({ at: NOW, baseline: 3, from: "0.1.150", ended: { at: NOW, by: "elsewhere", outcome: "updated" } }));
    expect(await updater(box).updating()).toBe(true);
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
    const again = await updater(box, { now: () => NOW + 1000 }).request(admin, { id: "req-0001" });
    expect(again).toMatchObject({ status: 409, body: { code: "running", status: { run: { outcome: "requested" } } } });
    box.finish("run=4\nstate=running\nat=1800000001\nran=1800000001\nop=req-0001\n");
    expect(await updater(box, { now: () => NOW + 2000 }).request(admin)).toMatchObject({ status: 409, body: { code: "running" } });
  });

  it("is refused for five minutes after the last one, and when there is nothing to update to", async () => {
    const box = host();
    expect((await updater(box).request(admin, { id: "req-0001" })).status).toBe(202);
    box.finish("run=4\nstate=done\nresult=refused\nat=1800000030\nran=1800000000\nop=req-0001\n");
    rmSync(box.request, { force: true });
    const soon = await updater(box, { now: () => NOW + 60_000 }).request(admin, { id: "req-0002" });
    expect(soon).toMatchObject({ status: 429, body: { code: "too-soon", status: { retryAt: NOW + REQUEST_GAP_MS } } });
    expect(existsSync(box.request)).toBe(false);
    expect((await updater(box, { now: () => NOW + REQUEST_GAP_MS + 1 }).request(admin, { id: "req-0003" })).status).toBe(202);
    const current = host();
    expect(await updater(current, { check: { ...available, available: false, latest: "0.1.150" } }).request(admin)).toMatchObject({ status: 409, body: { code: "up-to-date" } });
    expect(existsSync(current.request)).toBe(false);
  });

  it("is refused, with nothing written, where the button cannot work", async () => {
    const none = host({ runnerFile: null });
    expect(await updater(none).request(admin)).toMatchObject({ status: 409, body: { code: "unavailable", status: { mode: "command" } } });
    const held = host({ runnerFile: "layout=installer\ndir=/opt/seira\nheld=yes\nops=yes\n" });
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
    expect(readdirSync(join(box.dir, "request"))).toEqual(["withdrawn"]);
    expect(readdirSync(join(box.dir, "request", "withdrawn"))).toEqual(["req-0001"]);
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).toMatchObject({ ended: { by: "withdrawn", outcome: "not-started", at: NOW + START_WAIT_MS }, recorded: true });
    expect(JSON.parse(readFileSync(pendingFile(box), "utf8"))).not.toHaveProperty("takenAt");
    expect(await late.updating()).toBe(false);
    expect(late.handoff()).toBe(false);
  });

  it("reads the outcome after the restart, from what the runner wrote, and keeps it", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    rmSync(box.request);
    box.finish(DONE_UPDATED);
    expect((await updater(box, { version: "0.1.151", now: () => NOW + 130_000 }).status()).run).toEqual({ outcome: "updated", from: "0.1.150", to: "0.1.151", at: NOW, id: expect.any(String) });
    box.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\nop=req-0001\n");
    expect((await updater(box, { version: "0.1.151", now: () => NOW + 131_000 }).status()).run).toMatchObject({ outcome: "updated" });
    const other = host();
    await updater(other).request(admin, { id: "req-0001" });
    rmSync(other.request);
    other.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\nop=req-0001\n");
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
/** The runner claims the probe the server wrote and answers it: the request file goes, the receipt says idle for its id. */
const answerProbe = (box: ReturnType<typeof host>, at: number, text?: (id: string) => string) => {
  const id = readFileSync(box.request, "utf8").split("\n")[0]!;
  rmSync(box.request);
  writeFileSync(join(box.dir, "status", "receipt"), text ? text(id) : `op=${id}\nstate=idle\nkind=probe\nlast=req-0001\noutcome=updated\nat=${Math.floor(at / 1000) + 1}\n`);
  return id;
};
const RUNNING = "run=4\nstate=running\nat=1800000001\nran=1800000001\nop=req-0001\n";
const DONE_UPDATED = "run=4\nstate=done\nresult=updated\nat=1800000120\nran=1800000001\nop=req-0001\n";

describe("an update with too little space for a backup", () => {
  const token = "abcdef0123456789".repeat(2);
  const capable = "layout=installer\ndir=/opt/seira\nops=yes\ncleanup=yes\n";
  const report = "run=4\nstate=done\nresult=no-room\nat=1800000000\nop=req-0001\nversion=0.1.151\nneeded=5320\nfree=2929\n";
  const offer = `created=1799900000\nsize=3906\noffer=${token}\n`;
  const space = { neededMiB: 5320, freeMiB: 2929 };

  async function shortOfSpace(last = report + offer) {
    const box = host({ runnerFile: capable });
    const server = updater(box);
    await server.request(admin, { id: "req-0001" });
    took(box);
    box.finish(last);
    await server.status();
    return box;
  }

  it("offers one backup, accepts an immediate confirmed retry and records the removal after a restart", async () => {
    const box = await shortOfSpace();
    const server = updater(box);
    expect((await server.status()).run?.space).toEqual({ ...space, backup: { createdAt: 1_799_900_000_000, sizeMiB: 3906, token } });
    expect(await server.request(admin)).toMatchObject({ status: 429 });
    expect(await server.request(admin, { id: "req-0002", cleanup: token })).toMatchObject({ status: 202 });
    expect(readFileSync(box.request, "utf8")).toBe(`req-0002\ncleanup=${token}\n`);
    expect(readPendingFile(box)).toMatchObject({ id: "req-0002", cleanupRequested: true });
    took(box);
    box.finish("run=5\nstate=done\nresult=updated\nremoved=yes\nat=1800000120\nop=req-0002\n");
    const after = updater(box, { version: "0.1.151", now: () => NOW + 130_000 });
    expect((await after.status()).run).toMatchObject({ outcome: "updated", backupRemoved: true });
    const rows = (await rowsOf(box)).filter((row) => row.target?.id === "req-0002");
    expect(rows).toMatchObject([
      { action: "update.server", actor: admin, after: { cleanupRequested: true } },
      { action: "update.server-done", after: { cleanupRequested: true, backupRemoved: true } },
    ]);
    expect(JSON.stringify(rows)).not.toContain(token);
  });

  it("keeps the measured space when the offer expires or a different update replaces it", async () => {
    const box = await shortOfSpace();
    expect(readFileSync(pendingFile(box), "utf8")).not.toContain(token);
    const expired = updater(box, { now: () => NOW + 901_000 });
    expect((await expired.status()).run?.space).toEqual(space);
    expect(await expired.request(admin, { cleanup: token })).toMatchObject({ status: 409, body: { code: "backup-changed" } });
    const next = updater(box, { check: { ...available, latest: "0.1.152" } });
    expect((await next.status()).run?.space).toEqual(space);
    for (const changed of ["req-0002", "0.1.152", "free=1234"]) {
      const field = changed.startsWith("req") ? "req-0001" : changed.startsWith("free") ? "free=2929" : "0.1.151";
      box.finish(report.replace(field, changed) + offer);
      expect((await updater(box).status()).run?.space).toEqual(space);
    }
    expect(existsSync(box.request)).toBe(false);
  });

  it("requires the current Docker runner and the exact offer", async () => {
    const box = await shortOfSpace();
    const server = updater(box);
    expect(await server.request(admin, { cleanup: "0".repeat(32) })).toMatchObject({ status: 409, body: { code: "backup-changed" } });
    for (const runnerFile of [capable.replace("cleanup=yes", ""), capable + "held=yes\n", SERVICE_RUNNER + "cleanup=yes\n"]) {
      writeFileSync(join(box.dir, "status", "runner"), runnerFile);
      const active = runnerFile.startsWith("layout=service") ? updater(box, { install: "npm", check: npmCheck }) : server;
      expect((await active.status()).run?.space).toEqual(space);
      expect(await active.request(admin, { cleanup: token })).toMatchObject({ status: 409, body: { code: "backup-changed" } });
    }
    expect(existsSync(box.request)).toBe(false);
  });

  it("keeps automatic updates and routine retries free of cleanup instructions", async () => {
    const box = await shortOfSpace();
    const server = updater(box, { now: () => NOW + REQUEST_GAP_MS });
    expect(await server.request({ kind: "auto-update" }, { cleanup: token })).toMatchObject({ status: 403 });
    expect(await server.request({ kind: "loopback" }, { cleanup: token })).toMatchObject({ status: 403 });
    expect(await server.request(admin, { cleanup: token, resolve: true })).toMatchObject({ status: 400 });
    expect(await server.request({ kind: "auto-update" })).toMatchObject({ status: 202 });
    expect(readFileSync(box.request, "utf8")).toMatch(/^[a-f0-9-]{36}\n$/);
  });

  it("checks active work and reads the host report again after the lifecycle guard", async () => {
    const box = await shortOfSpace();
    const busy = updater(box, { turns: 1 });
    expect(await busy.request(admin, { cleanup: token })).toMatchObject({ status: 409, body: { code: "working" } });
    const changed = updater(box, { lifecycle: {
      hold: async () => { box.finish(report); return null; },
      exclusive: (work) => work(),
    } });
    expect(await changed.request(admin, { cleanup: token })).toMatchObject({ status: 409, body: { code: "backup-changed" } });
    expect(existsSync(box.request)).toBe(false);
  });

  it("reports the storage error independently of the update result", async () => {
    for (const storage of ["create", "measure", "journal", "changed", "remove"]) {
      const box = await shortOfSpace(report.replace("no-room", "refused") + offer + `storage=${storage}\n`);
      const { run } = await updater(box).status();
      expect(run).toMatchObject({ outcome: "not-changed", reason: "refused", storageError: storage });
      expect(run).not.toHaveProperty("space");
    }
    const failed = await shortOfSpace(report + offer + "removed=yes\n");
    expect((await updater(failed).status()).run).toMatchObject({ reason: "no-room", backupRemoved: true, space });
    expect((await updater(failed).status()).run?.space).not.toHaveProperty("backup");
  });

  it("ignores invalid sizes, dates and tokens without losing the outcome", () => {
    expect(parseRun(report.replace("free=2929", "free=0"))?.space?.freeMiB).toBe(0);
    for (const free of ["", "-1", "6000", "0x10", "999999999999999999", "1e2"]) {
      expect(parseRun(report.replace("free=2929", `free=${free}`) + offer)).not.toHaveProperty("space");
    }
    for (const value of [offer.replace(token, "volume"), offer.replace("3906", "1"), offer.replace("1799900000", "1800000001"), offer + "storage=unknown\n"]) {
      expect(parseRun(report + value)).not.toHaveProperty("offer");
    }
  });
});

const secondsAgo = (seconds: number) => NOW / 1000 - seconds;
const runningSince = (seconds: number) => `run=4\nstate=running\nat=${secondsAgo(seconds)}\nran=${secondsAgo(seconds)}\n`;

describe("whether an update runs", () => {
  it("is true for a recent running host run with no request of ours", async () => {
    const box = host({ last: runningSince(1000) });
    expect(await updater(box).updating()).toBe(true);
  });

  it("is true for a running host run of any age, and false when the host has no run file", async () => {
    expect(await updater(host({ last: runningSince(3 * 3600) })).updating()).toBe(true);
    expect(await updater(host({ last: runningSince(RUN_LIMIT_MS.docker / 1000) })).updating()).toBe(true);
    expect(await updater(host({ last: runningSince(RUN_LIMIT_MS.docker / 1000 + 1) })).updating()).toBe(true);
    expect(await updater(host({ last: runningSince(30 * 86_400) })).updating()).toBe(true);
    const service = (seconds: number) => host({ runnerFile: SERVICE_RUNNER, last: runningSince(seconds) });
    expect(await updater(service(3600), { install: "npm", check: npmCheck }).updating()).toBe(true);
    expect(await updater(service(RUN_LIMIT_MS.service / 1000 + 1), { install: "npm", check: npmCheck }).updating()).toBe(true);
    expect(await updater(service(3 * 3600), { install: "npm", check: npmCheck }).updating()).toBe(true);
    const none = host();
    rmSync(join(none.dir, "status", "last"));
    expect(await updater(none).updating()).toBe(false);
  });

  it("is false for a done host run, true for an open request of ours, and true when the host's run file can't be read", async () => {
    expect(await updater(host()).updating()).toBe(false);
    const asked = host();
    await updater(asked).request(admin, { id: "req-0001" });
    expect(await updater(asked).updating()).toBe(true);
    expect(await updater(host({ last: "garbled" })).updating()).toBe(true);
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
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(DONE_UPDATED);
    const later = updater(box, { now: () => NOW + 130_000 });
    expect(later.handoff()).toBe(true);
    await later.status();
    expect(later.handoff()).toBe(false);
    expect(readPendingFile(box).ended).toMatchObject({ by: "host" });
  });

  it("is true, and does not throw, when the request file can't be read", async () => {
    const box = host();
    const asked = updater(box);
    await asked.request(admin, { id: "req-0001" });
    for (const text of ["not json", JSON.stringify({ at: "x" }), JSON.stringify({ at: NOW, baseline: 3, from: "0.1.150", ended: { at: NOW, by: "elsewhere", outcome: "updated" } })]) {
      writeFileSync(pendingFile(box), text);
      expect(asked.handoff(), text).toBe(true);
    }
  });

  it("falls back to the host's run when no request of ours is open", () => {
    expect(updater(host({ last: "garbled" })).handoff()).toBe(true);
    expect(updater(host({ last: runningSince(600) })).handoff()).toBe(true);
    expect(updater(host({ last: runningSince(RUN_LIMIT_MS.docker / 1000 + 1) })).handoff()).toBe(true);
    expect(updater(host({ runnerFile: SERVICE_RUNNER, last: runningSince(3 * 3600) }), { install: "npm", check: npmCheck }).handoff()).toBe(true);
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

  it("turns uncertain, not ended, when the host wrote no report of this request within the limit of a Docker runner, and keeps the hold", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    const taken = NOW + 1000;
    await updater(box, { now: () => taken }).status();
    expect((await updater(box, { now: () => taken + RUN_LIMIT_MS.docker }).status()).run?.outcome).toBe("running");
    expect((await updater(box, { now: () => taken + RUN_LIMIT_MS.service + 1 }).status()).run?.outcome).toBe("running");
    const limit = updater(box, { now: () => taken + RUN_LIMIT_MS.docker + 1 });
    expect((await limit.status()).run).toMatchObject({ outcome: "uncertain", id: "req-0001" });
    expect(readPendingFile(box)).toMatchObject({ uncertain: { at: taken + RUN_LIMIT_MS.docker + 1 } });
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
    expect(limit.handoff()).toBe(true);
    expect(await limit.updating()).toBe(true);
    const fresh = updater(box, { now: () => taken + 10 * RUN_LIMIT_MS.docker });
    expect(fresh.handoff()).toBe(true);
    expect((await fresh.request(admin, { id: "req-0002" }))).toMatchObject({ status: 409, body: { code: "uncertain" } });
  });

  it("keeps an uncertain update uncertain when the version changed: a new version alone is not a report", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    await updater(box, { now: () => NOW + 1000 }).status();
    const limit = updater(box, { version: "0.1.151", now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 });
    expect((await limit.status()).run).toMatchObject({ outcome: "uncertain" });
    expect(limit.handoff()).toBe(true);
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
  });

  it("uses the two hour limit of a service runner", async () => {
    const box = host({ runnerFile: SERVICE_RUNNER });
    const options = { install: "npm" as const, check: npmCheck };
    await updater(box, options).request(admin, { id: "req-0001" });
    took(box);
    const taken = NOW + 1000;
    await updater(box, { ...options, now: () => taken }).status();
    expect((await updater(box, { ...options, now: () => taken + RUN_LIMIT_MS.service }).status()).run?.outcome).toBe("running");
    expect((await updater(box, { ...options, now: () => taken + RUN_LIMIT_MS.service + 1 }).status()).run).toMatchObject({ outcome: "uncertain" });
  });

  it("ends an uncertain update when a report with its id arrives later, and ignores one with another id", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    await updater(box, { now: () => NOW + 1000 }).status();
    const late = { version: "0.1.151", now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 };
    expect((await updater(box, late).status()).run?.outcome).toBe("uncertain");
    box.finish("run=5\nstate=done\nresult=updated\nat=1800000500\nran=1800000500\nop=req-0000\n");
    expect((await updater(box, late).status()).run?.outcome).toBe("uncertain");
    box.finish(DONE_UPDATED);
    expect((await updater(box, late).status()).run).toMatchObject({ outcome: "updated", to: "0.1.151" });
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "host" }, recorded: true });
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server", "update.server-done"]);
    expect(updater(box, late).handoff()).toBe(false);
  });

  it("stays uncertain across a restart of this server, and when the host's run file changes without this request's id", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(RUNNING);
    const late = { now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 };
    expect((await updater(box, late).status()).run?.outcome).toBe("uncertain");
    box.finish("run=5\nstate=running\nat=1800000900\nran=1800000900\n");
    const restarted = updater(box, late);
    expect((await restarted.status()).run?.outcome).toBe("uncertain");
    expect(restarted.handoff()).toBe(true);
  });

  it("holds until a storage error clears: a pending file that can't be written leaves the request open", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    const late = updater(box, { version: "0.1.151", now: () => NOW + 130_000 });
    box.finish(DONE_UPDATED);
    rmSync(pendingFile(box));
    mkdirSync(pendingFile(box));
    await late.status();
    expect(late.handoff()).toBe(true);
    expect(await late.updating()).toBe(true);
    rmSync(pendingFile(box), { recursive: true });
    writeFileSync(pendingFile(box), JSON.stringify({ at: NOW, baseline: 3, from: "0.1.150", id: "req-0001", actor: admin }));
    expect((await late.status()).run).toMatchObject({ outcome: "updated" });
    expect(late.handoff()).toBe(false);
  });

  it("closes an uncertain update for an admin as unconfirmed, with its own row, and refuses a close when none is uncertain", async () => {
    const box = host();
    const other = { kind: "session", sessionId: "s2", label: "Phone", email: "second@example.test" } as const;
    await updater(box).request(admin, { id: "req-0001" });
    expect(await updater(box).request(other, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-uncertain" } });
    took(box);
    await updater(box, { now: () => NOW + 1000 }).status();
    const late = updater(box, { now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 });
    expect((await late.status()).run?.outcome).toBe("uncertain");
    expect(await late.request(other, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    expect(readFileSync(box.request, "utf8")).toMatch(/^[0-9a-f-]{36}\nprobe\n$/);
    answerProbe(box, NOW + 1000 + RUN_LIMIT_MS.docker + 1);
    expect(await late.request(other, { resolve: true })).toMatchObject({ status: 200, body: { status: { run: { outcome: "unconfirmed" } } } });
    expect(late.handoff()).toBe(false);
    expect((await late.status()).run).toMatchObject({ outcome: "unconfirmed", id: "req-0001" });
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "owner", outcome: "unconfirmed" }, recorded: true });
    expect((await rowsOf(box)).map((row) => [row.action, row.actor])).toEqual([["update.server", admin], ["update.server-unconfirmed", other]]);
    expect(await late.request(other, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-uncertain" } });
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

  it("turns uncertain when the run of this request is older than the limit and no done report came", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(RUNNING);
    const runAt = 1_800_000_001_000;
    expect((await updater(box, { now: () => runAt + RUN_LIMIT_MS.docker }).status()).run?.outcome).toBe("running");
    expect((await updater(box, { now: () => runAt + RUN_LIMIT_MS.docker + 1 }).status()).run).toMatchObject({ outcome: "uncertain" });
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server"]);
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
    box.finish("run=4\nstate=done\nresult=updated\nat=1800000010\nran=1800000010\nop=req-0000\n");
    expect((await updater(box, { now: () => NOW + 60_000 }).status()).run?.outcome).toBe("requested");
    expect(readPendingFile(box)).toMatchObject({ baseline: 4 });
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    took(box);
    const alone = updater(box, { version: "0.1.151", now: () => NOW + 70_000 });
    expect((await alone.status()).run?.outcome).toBe("running");
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    expect(alone.handoff()).toBe(true);
    box.finish("run=5\nstate=done\nresult=updated\nat=1800000080\nran=1800000080\nop=req-0001\n");
    expect((await alone.status()).run).toMatchObject({ outcome: "updated", to: "0.1.151" });
    expect(readPendingFile(box)).toMatchObject({ baseline: 4, ended: { by: "host" }, recorded: true });
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0001"], ["update.server-done", "req-0001"]]);
  });

  it("holds a request of a version that kept no id as uncertain, with no rows, until an admin closes it", async () => {
    const box = host();
    writeFileSync(pendingFile(box), JSON.stringify({ at: NOW - 2 * 3600_000, baseline: 3, from: "0.1.150" }));
    const old = updater(box);
    expect((await old.status()).run).toMatchObject({ outcome: "uncertain" });
    expect(await rowsOf(box)).toHaveLength(0);
    expect(old.handoff()).toBe(true);
    expect(await old.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    expect(old.handoff()).toBe(true);
    answerProbe(box, NOW);
    expect(await old.request(admin, { resolve: true })).toMatchObject({ status: 200 });
    expect(old.handoff()).toBe(false);
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id])).toEqual([["update.server-unconfirmed", `host-run-3-${Math.floor((NOW - 2 * 3600_000) / 1000)}`]]);
  });

  it.each<[string, Partial<PendingUpdate>]>([
    ["an open", {}],
    ["an uncertain", { uncertain: { at: NOW - 3600_000 } }],
  ])("lets turns go for %s request of a version that kept no id once a runner with no probe reports a done run after its baseline", async (_, saved) => {
    const box = host({
      runnerFile: "layout=installer\ndir=/opt/seira\nheld=no\nrelease=yes\n",
      last: "run=4\nstate=done\nresult=updated\nat=1800000120\nran=1800000001\nversion=0.1.151\n",
    });
    writeFileSync(pendingFile(box), JSON.stringify({ at: NOW - 2 * 3600_000, baseline: 3, from: "0.1.150", ...saved }));
    const updated = updater(box, { version: "0.1.151" });
    expect((await updated.status()).run).toMatchObject({ outcome: "updated", to: "0.1.151" });
    expect(updated.handoff()).toBe(false);
    expect(await updated.updating()).toBe(false);
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "host", outcome: "updated" }, recorded: true });
    expect(await rowsOf(box)).toHaveLength(0);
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
    box.finish("run=4\nstate=done\nresult=rolled-back\nat=1800000120\nran=1800000001\nop=req-0001\n");
    await updater(box, { now: () => NOW + 130_000 }).status();
    expect((await rowsOf(box)).at(-1)).toMatchObject({ action: "update.server-failed", target: { id: "req-0001" }, after: { outcome: "rolled-back", ended: "host" } });
  });

  it("writes a failed row with a reason when the host did not change anything", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish("run=4\nstate=done\nresult=refused\nat=1800000030\nran=1800000000\nop=req-0001\n");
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
    expect(await updater(box).request(admin, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(pendingFile(box))).toBe(false);
  });

  it("refuses an id that a request used before, and records two distinct requests, each with its own rows", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(DONE_UPDATED);
    const later = { version: "0.1.151", now: () => NOW + REQUEST_GAP_MS + 1 };
    expect(await updater(box, later).request(admin, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "id-used" } });
    box.finish("run=5\nstate=done\nresult=updated\nat=1800000900\nran=1800000900\nop=req-0002\n");
    expect((await updater(box, { ...later, version: "0.1.150" }).request(admin, { id: "req-0002" })).status).toBe(202);
    took(box);
    await updater(box, { version: "0.1.151", now: () => NOW + 2 * REQUEST_GAP_MS }).status();
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id])).toEqual([
      ["update.server", "req-0001"], ["update.server-done", "req-0001"], ["update.server", "req-0002"], ["update.server-done", "req-0002"],
    ]);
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

  it("answers 500 unwritable, and keeps the request open and uncertain, when the host request can't be written", async () => {
    const box = host({ last: "run=3\nstate=done\nresult=updated\nat=1700000000\nran=0\nversion=0.1.149\n" });
    mkdirSync(join(box.dir, "request", "fresh"));
    const one = updater(box);
    expect(await one.request(admin, { id: "req-0001" })).toMatchObject({ status: 500, body: { code: "unwritable" } });
    expect(existsSync(box.request)).toBe(false);
    expect(readPendingFile(box)).toMatchObject({ id: "req-0001", uncertain: { at: NOW } });
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    expect(one.handoff()).toBe(true);
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id])).toEqual([["update.server", "req-0001"]]);
    rmSync(join(box.dir, "request", "fresh"), { recursive: true });
    expect(await one.request(admin, { id: "req-0002" })).toMatchObject({ status: 409, body: { code: "uncertain" } });
    expect(await one.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    answerProbe(box, NOW);
    expect(await one.request(admin, { resolve: true })).toMatchObject({ status: 200 });
    expect(one.handoff()).toBe(false);
  });
});

describe("a running record that is older than the limit of its runner", () => {
  const old = () => host({ last: runningSince(RUN_LIMIT_MS.docker / 1000 + 600) });

  it("holds turns and shows the update as unconfirmed, whatever its age", async () => {
    const box = old();
    const one = updater(box);
    expect(one.handoff()).toBe(true);
    expect(await one.updating()).toBe(true);
    expect((await one.status()).run).toMatchObject({ outcome: "uncertain", from: "0.1.150" });
    expect(await one.request(admin, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "uncertain" } });
    expect(existsSync(box.request)).toBe(false);
  });

  it("is let go by a live idle answer for the probe of the server, and not before", async () => {
    const box = old();
    const one = updater(box);
    expect(await one.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    expect(one.handoff()).toBe(true);
    answerProbe(box, NOW);
    expect(await one.request(admin, { resolve: true })).toMatchObject({ status: 200 });
    expect(one.handoff()).toBe(false);
    expect(await one.updating()).toBe(false);
    expect((await one.status()).run?.outcome).not.toBe("uncertain");
  });

  it("is not let go for a runner without probe support", async () => {
    const box = host({ runnerFile: "layout=installer\ndir=/opt/seira\nheld=no\nops=yes\n", last: runningSince(RUN_LIMIT_MS.docker / 1000 + 600) });
    const one = updater(box);
    expect(await one.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    expect(one.handoff()).toBe(true);
  });

  it("is let go by a newer done record of the host", async () => {
    const box = old();
    const one = updater(box);
    expect(one.handoff()).toBe(true);
    box.finish(`run=5\nstate=done\nresult=updated\nat=${NOW / 1000 - 10}\nran=${NOW / 1000 - 20}\n`);
    expect(one.handoff()).toBe(false);
    expect(await one.updating()).toBe(false);
  });

  it("is not let go by a close that was written before the record", async () => {
    const box = old();
    writeFileSync(pendingFile(box), JSON.stringify({ at: 1, baseline: 0, from: "0.1.149", recorded: true, ended: { at: 2, by: "owner", outcome: "unconfirmed" } }));
    expect(updater(box).handoff()).toBe(true);
  });
});

describe("the end of the last update, before the next operation", () => {
  const later = { now: () => NOW + REQUEST_GAP_MS + 1 };

  it("holds turns and refuses a new request while the end is not in the activity log, and accepts one after it is written", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(DONE_UPDATED);
    const logs = join(box.data, "admin-activity");
    rmSync(logs, { recursive: true, force: true });
    writeFileSync(logs, "not a folder");
    const next = updater(box, later);
    expect(next.handoff()).toBe(true);
    expect(await next.updating()).toBe(true);
    expect(await next.request(admin, { id: "req-0002" })).toMatchObject({ status: 500, body: { code: "unrecorded" } });
    expect(existsSync(box.request)).toBe(false);
    rmSync(logs);
    expect(await next.request(admin, { id: "req-0002" })).toMatchObject({ status: 202 });
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id])).toEqual([
      ["update.server", "req-0001"], ["update.server-done", "req-0001"], ["update.server", "req-0002"],
    ]);
  });

  it("refuses a new request while a recovery record is unresolved, and accepts one when it is resolved", async () => {
    const box = host();
    let open = true;
    const guard = createServerLifecycle({ moving: () => false, updating: () => false, recovery: () => open });
    const one = updater(box, { lifecycle: guard });
    expect(await one.request(admin, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(box.request)).toBe(false);
    open = false;
    expect(await one.request(admin, { id: "req-0001" })).toMatchObject({ status: 202 });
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

  it("keeps the file in withdrawn/ under its id as evidence, and only the rename that finds the file wins", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-withdraw-"));
    writeFileSync(join(folder, "request"), "req-0001\n");
    expect(withdrawRequest(join(folder, "request"), "req-0001")).toBe(true);
    expect(readFileSync(join(folder, "withdrawn", "req-0001"), "utf8")).toBe("req-0001\n");
    expect(withdrawRequest(join(folder, "request"), "req-0001")).toBe(false);
    writeFileSync(join(folder, "request"), "req-0002\n");
    rmSync(join(folder, "request"));
    expect(withdrawRequest(join(folder, "request"), "req-0002")).toBe(false);
    expect(readdirSync(join(folder, "withdrawn"))).toEqual(["req-0001"]);
    rmSync(folder, { recursive: true, force: true });
  });

  it("answers false when the file is gone, because the host took it", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-withdraw-"));
    expect(withdrawRequest(join(folder, "request"))).toBe(false);
    rmSync(folder, { recursive: true, force: true });
  });
});

describe("the barrier on a state that is not known", () => {
  const unreadableRun = (box: ReturnType<typeof host>) => {
    rmSync(join(box.dir, "status", "last"), { force: true });
    mkdirSync(join(box.dir, "status", "last"));
  };
  const barrier = (box: ReturnType<typeof host>, extra: Parameters<typeof updater>[1] = {}) => {
    const one = updater(box, extra);
    return createServerLifecycle({ moving: () => false, updating: () => one.updating(), updateHandoff: () => one.handoff() });
  };

  it("holds new bot turns while the host's run record can't be read", async () => {
    const box = host();
    unreadableRun(box);
    const one = updater(box);
    expect(one.handoff()).toBe(true);
    expect(await one.updating()).toBe(true);
    expect(barrier(box).turnHold()).toBe("updating");
    expect(await barrier(box).hold()).toBe("updating");
  });

  it("holds new bot turns while the host's run record is invalid", async () => {
    const box = host({ last: "run=x\nstate=sideways\n" });
    const one = updater(box);
    expect(one.handoff()).toBe(true);
    expect(await one.updating()).toBe(true);
    expect(barrier(box).turnHold()).toBe("updating");
  });

  it("lets go again when the record reads as a finished run", async () => {
    const box = host();
    unreadableRun(box);
    expect(updater(box).handoff()).toBe(true);
    rmSync(join(box.dir, "status", "last"), { recursive: true });
    box.finish(DONE_UPDATED);
    expect(updater(box).handoff()).toBe(false);
    expect(barrier(box).turnHold()).toBeNull();
  });

  it("keeps an open request of ours held, as uncertain, when its run record is past the limit and no report of it came", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    box.finish(RUNNING);
    const past = { now: () => 1_800_000_001_000 + RUN_LIMIT_MS.docker + 1 };
    const one = updater(box, past);
    expect((await one.status()).run).toMatchObject({ outcome: "uncertain" });
    expect(one.handoff()).toBe(true);
    expect(await one.updating()).toBe(true);
    expect(barrier(box, past).turnHold()).toBe("updating");
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });

  describe("closing an uncertain update", () => {
    const T = 1_800_000_001_000 + RUN_LIMIT_MS.docker + 1;
    async function uncertain() {
      const box = host();
      await updater(box).request(admin, { id: "req-0001" });
      took(box);
      box.finish(RUNNING);
      expect((await updater(box, { now: () => T }).status()).run?.outcome).toBe("uncertain");
      return box;
    }
    const closer = { kind: "session", sessionId: "s2", label: "Phone", email: "second@example.test" } as const;

    it("is refused while the runner gives no answer to the probe, for example while it runs an operation, and the hold stays", async () => {
      const box = await uncertain();
      const one = updater(box, { now: () => T });
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      expect(readPendingFile(box)).not.toHaveProperty("ended");
      expect(readPendingFile(box).probe).toMatchObject({ at: T });
      expect(one.handoff()).toBe(true);
    });

    it("is refused for an answer of another id, an older answer, an accepted receipt, and a receipt that can't be read", async () => {
      const box = await uncertain();
      const one = updater(box, { now: () => T });
      await one.request(closer, { resolve: true });
      answerProbe(box, T, () => "op=req-0009\nstate=idle\nkind=probe\nat=1900000000\n");
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      writeFileSync(join(box.dir, "status", "receipt"), `op=${readPendingFile(box).probe.id}\nstate=idle\nkind=probe\nat=1700000000\n`);
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      writeFileSync(join(box.dir, "status", "receipt"), `op=${readPendingFile(box).probe.id}\nstate=accepted\nat=1900000000\n`);
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      writeFileSync(join(box.dir, "status", "receipt"), "garbled");
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
      expect(readPendingFile(box)).not.toHaveProperty("ended");
      expect(one.handoff()).toBe(true);
    });

    it("sends no probe to a runner that does not answer probes, and refuses the close", async () => {
      const box = await uncertain();
      writeFileSync(join(box.dir, "status", "runner"), "layout=installer\ndir=/opt/seira\nheld=no\nops=yes\n");
      const one = updater(box, { now: () => T });
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      expect(existsSync(box.request)).toBe(false);
      expect(readPendingFile(box)).not.toHaveProperty("probe");
      expect(one.handoff()).toBe(true);
    });

    it("takes an old probe back when it is not claimed in time, and writes a new one", async () => {
      const box = await uncertain();
      await updater(box, { now: () => T }).request(closer, { resolve: true });
      const first = readFileSync(box.request, "utf8").split("\n")[0]!;
      const later = updater(box, { now: () => T + 3 * 60_000 });
      expect(await later.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      const second = readFileSync(box.request, "utf8").split("\n")[0]!;
      expect(second).not.toBe(first);
      expect(existsSync(join(box.dir, "request", "withdrawn", first))).toBe(true);
      answerProbe(box, T + 3 * 60_000);
      expect(await later.request(closer, { resolve: true })).toMatchObject({ status: 200 });
    });

    it("never takes the probe in the request slot for the update's own request", async () => {
      const box = await uncertain();
      await updater(box, { now: () => T }).request(closer, { resolve: true });
      const waiting = updater(box, { now: () => T + 90_000 });
      expect((await waiting.status()).run?.outcome).toBe("uncertain");
      expect(existsSync(box.request)).toBe(true);
      expect(readPendingFile(box)).not.toHaveProperty("ended");
    });

    it("closes as unconfirmed, never as a success, on an idle answer to its own probe, and clears the probe", async () => {
      const box = await uncertain();
      const one = updater(box, { now: () => T });
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
      answerProbe(box, T);
      expect(await one.request(closer, { resolve: true })).toMatchObject({ status: 200, body: { status: { run: { outcome: "unconfirmed" } } } });
      expect(readPendingFile(box)).toMatchObject({ ended: { by: "owner", outcome: "unconfirmed" } });
      expect(readPendingFile(box)).not.toHaveProperty("probe");
      expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server", "update.server-unconfirmed"]);
      expect(one.handoff()).toBe(false);
    });
  });

  it("keeps the request uncertain, and the turns held, when it can't be written and a request file might be left", async () => {
    const box = host({ last: "run=3\nstate=done\nresult=updated\nat=1700000000\nran=0\nversion=0.1.149\n" });
    leftover.on = true;
    try {
      const answer = await updater(box).request(admin, { id: "req-0001" });
      expect(answer).toMatchObject({ status: 500, body: { code: "unwritable" } });
    } finally {
      leftover.on = false;
    }
    expect(existsSync(box.request)).toBe(true);
    expect(readPendingFile(box)).toMatchObject({ id: "req-0001", uncertain: { at: NOW } });
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    const one = updater(box);
    expect(one.handoff()).toBe(true);
    expect(barrier(box).turnHold()).toBe("updating");
  });
});

describe("the runner's receipt", () => {
  const writeReceipt = (box: ReturnType<typeof host>, text: string) => writeFileSync(join(box.dir, "status", "receipt"), text);
  const pastLimit = { now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 };

  it("ends the hold as not changed on a receipt of this id that says rejected", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    writeReceipt(box, "op=req-0001\nstate=rejected\nreason=reused\nat=1800000010\n");
    const one = updater(box, { now: () => NOW + 10_000 });
    expect((await one.status()).run).toMatchObject({ outcome: "not-changed", reason: "refused" });
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "rejected" }, recorded: true });
    expect((await rowsOf(box)).map((row) => row.action)).toEqual(["update.server", "update.server-failed"]);
    expect(one.handoff()).toBe(false);
  });

  it("ignores a receipt of another id, and an accepted receipt does not end the hold", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    writeReceipt(box, "op=req-0000\nstate=rejected\nreason=reused\nat=1800000010\n");
    const one = updater(box, { now: () => NOW + 10_000 });
    expect((await one.status()).run?.outcome).toBe("running");
    writeReceipt(box, "op=req-0001\nstate=accepted\nat=1800000010\n");
    expect((await one.status()).run?.outcome).toBe("running");
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });

  it("ends the hold on a terminal report of this id", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    writeReceipt(box, "op=req-0001\nstate=accepted\nat=1800000010\n");
    box.finish(DONE_UPDATED);
    const one = updater(box, { version: "0.1.151", now: () => NOW + 130_000 });
    expect((await one.status()).run).toMatchObject({ outcome: "updated" });
    expect(one.handoff()).toBe(false);
  });

  it("holds, and turns uncertain, when the request file is missing and no receipt or report of this id came", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    await updater(box, { now: () => NOW + 1000 }).status();
    const one = updater(box, pastLimit);
    expect((await one.status()).run).toMatchObject({ outcome: "uncertain" });
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });

  it("recovers from what is on disk after a restart of this server, in each state", async () => {
    const asked = async () => {
      const box = host();
      await updater(box).request(admin, { id: "req-0001" });
      return box;
    };
    const after = { now: () => NOW + 10_000 };
    const waiting = await asked();
    expect((await updater(waiting, after).status()).run?.outcome).toBe("requested");
    expect(updater(waiting, after).handoff()).toBe(true);
    // The runner claimed the file and stopped before its receipt: held, never ended.
    const claimed = await asked();
    took(claimed);
    expect((await updater(claimed, after).status()).run?.outcome).toBe("running");
    expect(updater(claimed, after).handoff()).toBe(true);
    expect(readPendingFile(claimed)).not.toHaveProperty("ended");
    const accepted = await asked();
    took(accepted);
    writeReceipt(accepted, "op=req-0001\nstate=accepted\nat=1800000010\n");
    expect((await updater(accepted, after).status()).run?.outcome).toBe("running");
    expect(updater(accepted, after).handoff()).toBe(true);
    const rejected = await asked();
    took(rejected);
    writeReceipt(rejected, "op=req-0001\nstate=rejected\nreason=reused\nat=1800000010\n");
    expect((await updater(rejected, after).status()).run?.outcome).toBe("not-changed");
    expect(updater(rejected, after).handoff()).toBe(false);
    const finished = await asked();
    took(finished);
    finished.finish(DONE_UPDATED);
    expect((await updater(finished, { version: "0.1.151", now: () => NOW + 130_000 }).status()).run?.outcome).toBe("updated");
    expect(updater(finished, { version: "0.1.151", now: () => NOW + 130_000 }).handoff()).toBe(false);
  });

  it("keeps the hold when the request is withdrawn by this server only through its own rename", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    const stale = updater(box, { now: () => NOW + START_WAIT_MS });
    expect((await stale.status()).run).toMatchObject({ outcome: "not-started" });
    expect(readFileSync(join(box.dir, "request", "withdrawn", "req-0001"), "utf8")).toBe("req-0001\n");
    expect(existsSync(box.request)).toBe(false);
    expect(stale.handoff()).toBe(false);
    const raced = host();
    await updater(raced).request(admin, { id: "req-0001" });
    took(raced);
    const lost = updater(raced, { now: () => NOW + START_WAIT_MS });
    expect((await lost.status()).run?.outcome).not.toBe("not-started");
    expect(existsSync(join(raced.dir, "request", "withdrawn"))).toBe(false);
    expect(lost.handoff()).toBe(true);
  });

  it("holds while the receipt can't be read, and lets go again once it reads", async () => {
    const box = host();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    writeReceipt(box, "garbled");
    const one = updater(box, { now: () => NOW + 10_000 });
    await one.status();
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    writeReceipt(box, "op=req-0001\nstate=rejected\nreason=reused\nat=1800000010\n");
    expect((await one.status()).run).toMatchObject({ outcome: "not-changed" });
    expect(one.handoff()).toBe(false);
  });
});

describe("the shared lifecycle guard", () => {
  it("refuses an update and an owner close while a recovery record can't be confirmed, and again lets them through when it can", async () => {
    let bad = false;
    const guard = createServerLifecycle({ moving: () => false, updating: () => false, recovery: () => bad });
    const box = host();
    const one = updater(box, { lifecycle: guard });
    bad = true;
    expect(await guard.hold()).toBe("unknown");
    expect(await guard.holdApartFromRestart()).toBe("unknown");
    expect(await guard.recoveryHold()).toBe("unknown");
    expect(await one.request(admin, { id: "req-0001" })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(box.request)).toBe(false);
    bad = false;
    expect(await one.request(admin, { id: "req-0001" })).toMatchObject({ status: 202 });
    took(box);
    await updater(box, { lifecycle: guard, now: () => NOW + 1000 }).status();
    const late = updater(box, { lifecycle: guard, now: () => NOW + 1000 + RUN_LIMIT_MS.docker + 1 });
    expect((await late.status()).run?.outcome).toBe("uncertain");
    bad = true;
    expect(await late.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "unknown" } });
    expect(existsSync(box.request)).toBe(false);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    bad = false;
    expect(await late.request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    answerProbe(box, NOW + 1000 + RUN_LIMIT_MS.docker + 1);
    expect(await late.request(admin, { resolve: true })).toMatchObject({ status: 200 });
  });

  it("treats a recovery source that throws as not confirmed", async () => {
    const guard = createServerLifecycle({ moving: () => false, updating: () => false, recovery: () => { throw new Error("x"); } });
    expect(await guard.hold()).toBe("unknown");
  });
});

describe("a status read while a request is written", () => {
  it("does not count the request as taken: one that no host takes is taken back, and the hold ends", async () => {
    const box = host();
    const one = updater(box);
    const asked = one.request(admin, { id: "req-0001" });
    for (let turn = 0; turn < 500 && !existsSync(pendingFile(box)); turn++) await new Promise((done) => setImmediate(done));
    expect(existsSync(box.request)).toBe(false);
    await one.status();
    expect(await asked).toMatchObject({ status: 202 });
    expect(readPendingFile(box)).toHaveProperty("takenAt");
    const later = updater(box, { now: () => NOW + START_WAIT_MS + 1 });
    expect((await later.status()).run).toMatchObject({ outcome: "not-started" });
    expect(later.handoff()).toBe(false);
  });
});

describe("an update that stays uncertain", () => {
  const LATE = Date.parse("2027-01-15T13:00:00Z");
  const BEFORE = LATE - RUN_LIMIT_MS.docker - 3_600_000;
  const TICK = 30_000;
  afterEach(() => {
    vi.useRealTimers();
  });
  const actions = (box: ReturnType<typeof host>) => {
    const file = join(box.data, "admin-activity", "2027-01.ndjson");
    return (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line) as Record<string, any>).filter((row) => row.action === "update.server-unconfirmed");
  };
  /** An update to 0.1.151 that the host took and never reported as done; then this server runs `version`, and the update has just turned uncertain. */
  async function uncertain(options: { version?: string; runnerFile?: string; report?: boolean } = {}) {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"], now: BEFORE });
    const box = host({ runnerFile: options.runnerFile });
    const now = () => Date.now();
    await updater(box, { now }).request(admin, { id: "req-0001" });
    took(box);
    if (options.report !== false) box.finish(`run=4\nstate=running\nat=${BEFORE / 1000 + 1}\nran=${BEFORE / 1000 + 1}\nop=req-0001\n`);
    await updater(box, { now }).status();
    vi.clearAllTimers();
    vi.setSystemTime(LATE);
    const one = updater(box, { now, version: options.version ?? "0.1.151" });
    expect((await one.status()).run).toMatchObject({ outcome: "uncertain" });
    return { box, one, now };
  }
  /** Real time for a row on its way to the disk. */
  const written = () => new Promise((done) => setTimeout(done, 300));
  const settle = async () => {
    for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
  };
  const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += TICK) {
      vi.advanceTimersByTime(TICK);
      await settle();
    }
  };

  it.each([["with a running report of the cut-off run", true], ["with no report", false]])("ends as unconfirmed after the time limit, on an idle answer, once this server runs the version it asked for, %s", async (_, report) => {
    const { box, one } = await uncertain({ report });
    await pass(CONFIRM_AFTER_MS);
    expect(existsSync(box.request)).toBe(false);
    expect(one.handoff()).toBe(true);
    await pass(TICK);
    expect(readFileSync(box.request, "utf8")).toMatch(/\nprobe\n$/);
    expect(one.handoff()).toBe(true);
    const probe = answerProbe(box, Date.now());
    await pass(TICK);
    await vi.waitFor(() => expect(one.handoff()).toBe(false));
    expect(readPendingFile(box)).toMatchObject({ ended: { by: "host", outcome: "unconfirmed", to: "0.1.151" }, recorded: true });
    expect((await one.status()).run).toMatchObject({ outcome: "unconfirmed", unreported: true });
    expect(actions(box)).toEqual([expect.objectContaining({ target: expect.objectContaining({ id: "req-0001" }), actor: admin, after: expect.objectContaining({ outcome: "unconfirmed", ended: "host", probe }) })]);
  });

  it("does not end while the runner gives no idle answer, as when an update still runs, and asks again only after the gap", async () => {
    const { box, one } = await uncertain();
    await pass(CONFIRM_AFTER_MS + TICK);
    const first = readFileSync(box.request, "utf8").split("\n")[0]!;
    rmSync(box.request);
    await pass(CONFIRM_GAP_MS - TICK);
    expect(existsSync(box.request)).toBe(false);
    await pass(TICK);
    expect(readFileSync(box.request, "utf8").split("\n")[0]).not.toBe(first);
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
    expect(actions(box)).toEqual([]);
  });

  it("does not take a broken file in the request slot for the request, which the host took long ago", async () => {
    const { box, one } = await uncertain({ report: false });
    writeFileSync(box.request, "");
    await pass(3 * TICK);
    await written();
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });

  it("writes the question whole, never a part of it that the runner reads as a request", async () => {
    const { box } = await uncertain();
    leftover.on = true;
    try {
      await pass(CONFIRM_AFTER_MS + TICK);
    } finally {
      leftover.on = false;
    }
    expect(readFileSync(box.request, "utf8")).toBe(`${readPendingFile(box).probe.id}\nprobe\n`);
  });

  it("names one end, in the record and in the log, when the host reports while the close is written", async () => {
    const { box, one } = await uncertain();
    await pass(CONFIRM_AFTER_MS + TICK);
    answerProbe(box, Date.now());
    vi.advanceTimersByTime(TICK);
    for (let turn = 0; turn < 200 && readPendingFile(box).ended === undefined; turn++) {
      box.finish(`run=4\nstate=done\nresult=updated\nat=${Math.floor(Date.now() / 1000)}\nran=1\nop=req-0001\n`);
      await one.status();
      await new Promise((done) => setImmediate(done));
    }
    await written();
    const rows = readFileSync(join(box.data, "admin-activity", "2027-01.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>).filter((row) => row.action !== "update.server");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after.outcome).toBe(readPendingFile(box).ended.outcome);
  });

  it("does not end on an old idle answer: it asks again", async () => {
    const { box, one, now } = await uncertain();
    await pass(CONFIRM_AFTER_MS + TICK);
    const first = answerProbe(box, Date.now());
    const later = Date.now() + CONFIRM_GAP_MS;
    vi.clearAllTimers();
    vi.setSystemTime(later);
    updater(box, { now, version: "0.1.151" });
    await settle();
    await pass(TICK);
    await written();
    expect(one.handoff()).toBe(true);
    expect(readFileSync(box.request, "utf8").split("\n")[0]).not.toBe(first);
  });

  it("asks nothing while a recovery record is unresolved", async () => {
    const { box, now } = await uncertain();
    vi.clearAllTimers();
    vi.setSystemTime(LATE);
    updater(box, { now, version: "0.1.151", lifecycle: createServerLifecycle({ moving: () => false, updating: () => false, recovery: () => true }) });
    await settle();
    await pass(CONFIRM_AFTER_MS + 2 * TICK);
    expect(existsSync(box.request)).toBe(false);
  });

  it("does not end on an idle answer when a new run was reported after the question", async () => {
    const { box, one } = await uncertain();
    await pass(CONFIRM_AFTER_MS + TICK);
    answerProbe(box, Date.now());
    box.finish(`run=5\nstate=running\nat=${Math.floor(Date.now() / 1000) + 2}\nran=1\n`);
    await pass(2 * TICK);
    await written();
    expect(actions(box)).toEqual([]);
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });

  it.each([
    ["this server still runs the version from before", { version: "0.1.150" }],
    ["this server runs another version", { version: "0.1.152" }],
    ["the runner answers no probe", { runnerFile: "layout=installer\ndir=/opt/seira\nheld=no\nops=yes\n" }],
  ])("asks nothing and keeps the hold when %s", async (_, options) => {
    const { box, one } = await uncertain(options);
    await pass(CONFIRM_AFTER_MS + 10 * TICK);
    expect(existsSync(box.request)).toBe(false);
    expect(one.handoff()).toBe(true);
    expect(readPendingFile(box)).not.toHaveProperty("ended");
  });
});

describe("a close of a cut-off host run that the runner did not answer", () => {
  const cutOff = async () => {
    const box = host({ last: runningSince(RUN_LIMIT_MS.docker / 1000 + 600) });
    expect(await updater(box).request(admin, { resolve: true })).toMatchObject({ status: 409, body: { code: "not-idle" } });
    took(box);
    return box;
  };
  const done = (run: number) => `run=${run}\nstate=done\nresult=updated\nat=${NOW / 1000 + 20}\nran=${NOW / 1000 + 10}\n`;

  it("ends as unconfirmed, with its own row, when a later run ends", async () => {
    const box = await cutOff();
    const run = Number(/^run=(\d+)/m.exec(readFileSync(join(box.dir, "status", "last"), "utf8"))![1]);
    box.finish(done(run + 1));
    const one = updater(box, { now: () => NOW + 60_000 });
    expect((await one.status()).run).toMatchObject({ outcome: "unconfirmed", unreported: true });
    await one.status();
    expect(one.handoff()).toBe(false);
    expect((await rowsOf(box)).map((row) => [row.action, row.target?.id, row.after])).toEqual([
      ["update.server-unconfirmed", expect.stringMatching(new RegExp(`^host-run-${run}-`)), { outcome: "unconfirmed", hostRun: run, ended: "host" }],
    ]);
  });

  it("stays open when the later run only says that another update held the lock", async () => {
    const box = await cutOff();
    box.finish("run=900\nstate=done\nresult=busy\nat=1800000020\nran=1800000010\n");
    const one = updater(box, { now: () => NOW + 60_000 });
    expect((await one.status()).run).toMatchObject({ outcome: "uncertain" });
    expect(one.handoff()).toBe(true);
  });

  it("ends with the outcome of that run when the host reports it after all", async () => {
    const box = await cutOff();
    const run = Number(/^run=(\d+)/m.exec(readFileSync(join(box.dir, "status", "last"), "utf8"))![1]);
    box.finish(done(run));
    const one = updater(box, { version: "0.1.151", now: () => NOW + 60_000 });
    expect((await one.status()).run).toMatchObject({ outcome: "updated" });
    expect(one.handoff()).toBe(false);
  });
});

describe("the update that holds turns", () => {
  it("is named, with its start, for a request and for a host run, is null when nothing holds, and has no start when the state can't be read", async () => {
    const box = host();
    expect(updater(box).holding()).toBeNull();
    await updater(box).request(admin, { id: "req-0001" });
    took(box);
    expect(updater(box, { now: () => NOW + 1000 }).holding()).toEqual({ id: "req-0001", since: NOW });
    writeFileSync(pendingFile(box), "not json");
    expect(updater(box).holding()).toEqual({ id: "unreadable", since: null });
    const run = updater(host({ last: "run=7\nstate=running\nat=1799999000\nran=1799999000\n" })).holding();
    expect(run).toEqual({ id: "host-run-7-1799999000", since: 1_799_999_000_000 });
  });
});
