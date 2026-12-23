// deploy/update-runner.sh, the Update server button's host side, against the stand-in for Docker that update.sh's own
// test drives (fake-compose-docker.mjs): the server's request in, root's copy of update.sh run, the outcome out. The
// requester is treated as hostile throughout: anything running as the server's user can leave the request.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dockerRunnerSetup, parseRun, parseRunner } from "../../server/server-update.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { killRunnerSnippet, verifyCloseOfCutOffRun } from "./close-audit.ts";

const DEPLOY = join(import.meta.dirname, "..", "..", "deploy");
const RUNNER = join(DEPLOY, "update-runner.sh");
const FAKE = join(import.meta.dirname, "fake-compose-docker.mjs");
const REPO = "ghcr.io/seira-bot/seira";
const posix = process.platform !== "win32";

const id = (letter: string) => `sha256:${letter.repeat(64)}`;
type Image = { id: string; refs: string[]; version: string; local: boolean; engine: boolean; serves?: string; behaviour?: string; lastWords?: string; label?: string };
const OLD: Image = { id: id("a"), refs: [`${REPO}:latest`, `${REPO}@${id("1")}`], version: "0.1.150", local: true, engine: true };
const NEW: Image = { id: id("b"), refs: [`${REPO}@${id("2")}`, `${REPO}:v0.1.151`], version: "0.1.151", local: false, engine: true };
const NEXT: Image = { id: id("d"), refs: [`${REPO}@${id("4")}`, `${REPO}:v0.1.152`], version: "0.1.152", local: false, engine: true };
const OLDER: Image = { id: id("c"), refs: [`${REPO}@${id("3")}`, `${REPO}:v0.1.100`], version: "0.1.100", local: false, engine: true };
const EVIL = `${REPO}@${id("3")}`;
const EARLIER_COPY = "deploy_data-before-update-20261101T000000Z";
const RUNNER_COPY = "deploy_data-before-update-20261102T000000Z";
const OLD_RUNNER_COPY = "deploy_data-before-update-20261031T000000Z";
const OLD_CREATED = "2026-10-31T00:00:00Z";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A checkout's deploy/ folder running `running`, with root's folder as `--install` leaves it. */
function install(options: { stable?: Image; running?: Image; updater?: "real" | "recorder"; earlierCopy?: boolean; runnerCopy?: boolean; earlierLabels?: boolean; freeKb?: number } = {}) {
  const running = options.running ?? OLD;
  const stable = options.stable ?? NEW;
  const root = mkdtempSync(join(tmpdir(), "seira-update-runner-"));
  dirs.push(root);
  const deploy = join(root, "deploy");
  const state = join(root, "state");
  const fake = join(root, "fake");
  const bin = join(root, "bin");
  const data = join(fake, "volumes", "deploy_data");
  for (const dir of [bin, deploy, join(data, ".seira"), join(state, "request"), join(state, "status")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(data, ".seira", "bots.json"), '[{"name":"Mira"}]');
  writeFileSync(join(deploy, "docker-compose.yml"), "services: {}\n");
  writeFileSync(join(deploy, ".env"), "DOMAIN=seira.example.test\n");
  const argv = join(root, "update-sh-argv");
  // A stand-in that says what a plain run would take, and notes every real run's arguments.
  const recorder = `[ "\${3:-}" = --print-target ] && { echo "${NEW.refs[0]} 0.1.151"; exit 0; }\nprintf '%s\\n' "$#:$*:\${SEIRA_UPDATE_BY_RUNNER:-}" >> "${argv}"\n`;
  // Root's copy and the install's own are the same file, as --install leaves them.
  for (const where of [deploy, state]) {
    if (options.updater === "recorder") writeFileSync(join(where, "update.sh"), recorder);
    else copyFileSync(join(DEPLOY, "update.sh"), join(where, "update.sh"));
  }
  writeFileSync(join(bin, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  // The user's groups, a folder's group and the group list, as the test says: never the machine's own (a CI user may be in
  // the docker group, a Mac's temporary folders belong to group wheel).
  writeFileSync(join(bin, "id"), '#!/bin/sh\ncase "$1" in -nG) echo "${FAKE_GROUPS:-staff}" ;; *) exec /usr/bin/id "$@" ;; esac\n');
  writeFileSync(join(bin, "getent"), '#!/bin/sh\ncase "$1" in\n  group) [ -n "${FAKE_GETENT:-}" ] || exit 2; echo "$FAKE_GETENT" ;;\n  passwd) [ -n "${FAKE_PASSWD:-}" ] || exit 2; printf "%s\\n" "$FAKE_PASSWD" ;;\n  *) exit 2 ;;\nesac\n');
  writeFileSync(join(bin, "stat"), `#!/bin/sh
case "$*" in
  *" %g "*) echo "\${FAKE_GID:-1000}"; exit 0 ;;
  *"%U:%G"* | *"%Su:%Sg"*) for last; do :; done; echo "$(/usr/bin/stat -L -c %U "$last" 2>/dev/null || /usr/bin/stat -L -f %Su "$last"):\${FAKE_GROUP:-staff}"; exit 0 ;;
  *" %G "* | *" %Sg "*) echo "\${FAKE_GROUP:-staff}"; exit 0 ;;
esac
exec /usr/bin/stat "$@"
`);
  for (const name of ["docker", "id", "getent", "stat"]) chmodSync(join(bin, name), 0o755);
  const images = [running, stable, NEW, NEXT, OLDER].filter((image, at, all) => all.findIndex((other) => other.id === image.id) === at).map((image) => ({ ...image, local: image === running || image.local }));
  const labels: Record<string, string[]> = {};
  if (options.earlierCopy) {
    mkdirSync(join(fake, "volumes", EARLIER_COPY), { recursive: true });
    writeFileSync(join(fake, "volumes", EARLIER_COPY, "the-last-good-data.txt"), "good");
    labels[EARLIER_COPY] = ["com.seira.role=update-backup", "com.seira.project=deploy", "com.seira.data=deploy_data", `com.seira.image=${running.id}`];
  }
  if (options.runnerCopy) {
    mkdirSync(join(fake, "volumes", RUNNER_COPY), { recursive: true });
    writeFileSync(join(fake, "volumes", RUNNER_COPY, "the-last-good-data.txt"), "good");
    labels[RUNNER_COPY] = ["com.seira.role=update-backup", "com.seira.project=deploy", "com.seira.data=deploy_data", `com.seira.image=${running.id}`, "com.seira.by=runner"];
  }
  if (options.earlierLabels) for (const [name, list] of Object.entries(labels)) labels[name] = list.map((label) => label.replace("com.seira.", "com.mausbot."));
  writeFileSync(join(fake, "state.json"), JSON.stringify({
    serial: 1, composeReadsPin: true, defaultImage: `${REPO}:latest`, dataVolume: "deploy_data", images, volumeLabels: labels,
    ...(options.freeKb === undefined ? {} : { freeKb: options.freeKb }),
    containers: { seira: { id: "seira-1", image: running.id, status: "running", restarts: 0, started: "start-1" }, caddy: { id: "caddy-1", status: "running" } },
  }));
  const setStable = (image: Image) => writeFileSync(join(root, "stable.json"), JSON.stringify({ channel: "stable", version: image.version, image: image.refs.find((ref) => ref.includes("@sha256:")) }));
  setStable(stable);
  writeFileSync(join(state, "status", "runner"), `layout=compose\ndir=${deploy}\nheld=no\n`);
  // The test's own user owns the checkout and cannot run Docker: trusted, as --install --trust-folder-owner leaves it.
  writeFileSync(join(state, "trust"), `dir=${deploy}\n`);
  writeFileSync(join(state, "status", "last"), "run=0\nstate=done\nresult=updated\nat=0\nran=0\n");
  const request = join(state, "request", "request");
  const policy = join(root, "policy.json");
  const run = (env: Record<string, string> = {}) => spawnSync("sh", [RUNNER], {
    encoding: "utf8", timeout: 60_000,
    env: {
      // The unit's own environment, as --install writes it, and nothing from the request.
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root, FAKE_DOCKER_DIR: fake, SEIRA_INSTALL_DIR: deploy, SEIRA_UPDATE_STATE_DIR: state,
      SEIRA_UPDATE_POLICY: policy, SEIRA_STABLE_URL: `file://${join(root, "stable.json")}`, SEIRA_NEWEST_URL: `file://${join(root, "newest.json")}`,
      SEIRA_UPDATE_POLL_S: "0", SEIRA_UPDATE_WAIT_S: "120", SEIRA_UPDATE_ENGINE_WAIT_S: "1", SEIRA_RUNNER_QUIET_S: "0", SEIRA_RUNNER_IDLE_S: "0", ...env,
    },
  });
  const fakeState = () => JSON.parse(readFileSync(join(fake, "state.json"), "utf8"));
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trim().split("\n") : []);
  return {
    root, deploy, state, fake, request, policy, run, setStable, calls, fakeState,
    ask: (env: Record<string, string> = {}) => {
      writeFileSync(request, "x\n");
      return run(env);
    },
    last: () => parseRun(readFileSync(join(state, "status", "last"), "utf8")),
    lastText: () => readFileSync(join(state, "status", "last"), "utf8"),
    runnerInfo: () => parseRunner(readFileSync(join(state, "status", "runner"), "utf8")),
    argv: () => (existsSync(argv) ? readFileSync(argv, "utf8").trim().split("\n") : []),
    env: () => readFileSync(join(deploy, ".env"), "utf8"),
    copies: () => Object.keys(fakeState().volumeLabels ?? {}).filter((name) => name.startsWith("deploy_data-before-update-")).sort(),
    blocked: () => existsSync(join(state, "blocked")),
    personRun: (env: Record<string, string> = {}) => spawnSync("bash", [join(deploy, "update.sh"), "--dir", deploy], {
      encoding: "utf8", input: "", timeout: 60_000,
      env: {
        PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root, FAKE_DOCKER_DIR: fake, SEIRA_UPDATE_STATE_DIR: state, SEIRA_STABLE_URL: `file://${join(root, "stable.json")}`,
        SEIRA_UPDATE_POLL_S: "0", SEIRA_UPDATE_WAIT_S: "120", SEIRA_UPDATE_ENGINE_WAIT_S: "1", ...env,
      },
    }),
  };
}

function lowSpaceInstall() {
  const box = install({ earlierCopy: true, runnerCopy: true, freeKb: 1500 * 1024 });
  const previous = join(box.deploy, ".update", "last");
  mkdirSync(join(box.deploy, ".update"));
  writeFileSync(previous, `phase=wait\ntarget_id=${OLD.id}\ndata=deploy_data\nbackup=${RUNNER_COPY}\nproject=deploy\n`);
  mkdirSync(join(box.fake, "volumes", OLD_RUNNER_COPY));
  writeFileSync(join(box.fake, "volumes", OLD_RUNNER_COPY, "bots.json"), "[]");
  const state = box.fakeState();
  state.volumeLabels[OLD_RUNNER_COPY] = state.volumeLabels[RUNNER_COPY];
  const patch = (changes: Record<string, unknown>) => writeFileSync(join(box.fake, "state.json"), JSON.stringify({ ...box.fakeState(), ...changes }));
  patch({
    dataKb: 1024 * 1024,
    volumeLabels: state.volumeLabels,
    volumeInfo: {
      [OLD_RUNNER_COPY]: { sizeKb: 1024 * 1024, created: OLD_CREATED },
      [EARLIER_COPY]: { sizeKb: 1024 * 1024, created: "2026-11-01T00:00:00Z" },
      [RUNNER_COPY]: { sizeKb: 1024 * 1024, created: "2026-11-02T00:00:00Z" },
    },
  });
  const changeCopy = (changes: Record<string, unknown>) => {
    const { volumeInfo } = box.fakeState();
    Object.assign(volumeInfo[OLD_RUNNER_COPY], changes);
    patch({ volumeInfo });
  };
  let serial = 0;
  const update = (token?: string) => {
    const op = `8d0c6a4e-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
    writeFileSync(box.request, `${op}\n${token ? `cleanup=${token}\n` : ""}`);
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(box.last(), box.lastText()).toMatchObject({ op, state: "done" });
    return Object.fromEntries(box.lastText().trim().split("\n").map((line) => line.split("=")));
  };
  const expectRunning = () => {
    expect(box.calls()).not.toContain("compose stop");
    expect(box.fakeState().containers.seira).toMatchObject({ id: "seira-1", image: OLD.id, status: "running" });
    expect(box.copies()).toEqual([OLD_RUNNER_COPY, EARLIER_COPY, RUNNER_COPY]);
    expect(readFileSync(previous, "utf8")).toContain(`backup=${RUNNER_COPY}\n`);
  };
  const offer = () => {
    const report = update();
    expect(report).toMatchObject({
      result: "no-room", needed: "2150", free: "1500", size: "1024",
      created: String(Date.parse(OLD_CREATED) / 1000), offer: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(box.last()?.offer?.token).toBe(report.offer);
    expectRunning();
    return report.offer;
  };
  return { ...box, patch, changeCopy, update, expectRunning, offer, previous };
}

/** What a server that wants more than "update now" might leave: flags, another image, an older version, a path. */
const GREEDY = `--rollback\n--allow-older\n--version 0.1.100\n--image ${EVIL}\nimage=${EVIL}\nversion=0.1.100\n--dir /etc\n$(touch /tmp/seira-pwned)\n`;

/** Root's tools without root: `id` says 0, `install` notes its owners and leaves them alone, `systemctl` notes what it is asked. */
function rootTools(root: string) {
  const fakes = join(root, "fakes");
  mkdirSync(fakes);
  const log = join(root, "root-tools.log");
  writeFileSync(join(fakes, "id"), '#!/bin/sh\ncase "$1" in -nG) echo "${FAKE_GROUPS:-staff}" ;; *) echo 0 ;; esac\n');
  writeFileSync(join(fakes, "install"), `#!/bin/sh
echo "install $*" >> "${log}"
args=""
while [ $# -gt 0 ]; do case "$1" in -o|-g) shift ;; *) args="$args $1" ;; esac; shift; done
# shellcheck disable=SC2086
exec /usr/bin/install $args
`);
  writeFileSync(join(fakes, "systemctl"), `#!/bin/sh\necho "systemctl $*" >> "${log}"\n`);
  for (const name of ["id", "install", "systemctl"]) chmodSync(join(fakes, name), 0o755);
  return { fakes, log: () => readFileSync(log, "utf8").trim().split("\n") };
}

// Nothing here waits on the clock (QUIET_S, GAP_S and IDLE_S are 0 unless a test says otherwise); the time is processes.
// Each run is the runner and update.sh in sh and bash, and every `docker` they call starts Node for the stand-in: 8 for a
// refused run, 24 for one with nothing to do, 57 for an update, 79 for one rolled back. A laptop does an update in about
// 2 s; a macOS CI runner took up to 3.4 times as long, so a test of five or six runs (7 to 9 s on a laptop) took 17 to 24 s
// there, over the 20 s default. A real hang is still cut off by each run's own 60 s limit.
describe.skipIf(!posix)("deploy/update-runner.sh", { timeout: hostTimeout(60_000) }, () => {
  it("is plain POSIX sh", () => {
    expect(spawnSync("sh", ["-n", RUNNER]).status).toBe(0);
    const dash = spawnSync("dash", ["-n", RUNNER]);
    if (!dash.error) expect(dash.status).toBe(0);
  });

  it("does nothing without a request", () => {
    const box = install();
    expect(box.run().status).toBe(0);
    // Only reads, to say again whether the running image is a released one.
    expect(box.calls().filter((call) => !/^(compose ps -aq|inspect -f|image inspect -f)/.test(call))).toEqual([]);
    expect(box.lastText()).toBe("run=0\nstate=done\nresult=updated\nat=0\nran=0\n");
    expect(box.runnerInfo()).toMatchObject({ release: true });
  });

  it("takes a request, runs root's copy of update.sh (stable, copy first) and writes how it ended", () => {
    const box = install();
    writeFileSync(box.request, "8d0c6a4e-0000-4000-8000-000000000000\n");
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(existsSync(box.request)).toBe(false);
    expect(box.last()).toEqual({ run: 1, state: "done", result: "updated", at: expect.any(Number), version: "0.1.151", op: "8d0c6a4e-0000-4000-8000-000000000000" });
    expect(box.fakeState().containers.seira).toMatchObject({ image: NEW.id, status: "running" });
    expect(box.env()).toContain(`SEIRA_IMAGE=${NEW.refs[0]}`);
    expect(box.calls().some((call) => call.includes("tar --no-recursion"))).toBe(true);
    expect(done.stdout).toContain("Updated from 0.1.150 to 0.1.151.");
  });

  it("runs the same update whatever the request says: no flag, image, version or path in it reaches update.sh", () => {
    const real = install();
    writeFileSync(real.request, GREEDY);
    expect(real.run().status).toBe(0);
    expect(real.last()?.result).toBe("updated");
    expect(real.fakeState().containers.seira.image).toBe(NEW.id);
    expect(real.calls().filter((call) => call.includes(EVIL) || call.includes("0.1.100"))).toEqual([]);
    expect(existsSync("/tmp/seira-pwned")).toBe(false);

    const recorded = install({ updater: "recorder" });
    writeFileSync(recorded.request, GREEDY);
    recorded.run();
    expect(recorded.argv()).toEqual([`2:--dir ${recorded.deploy}:1`]);
  });

  it("copies only a valid operation id of the request into its reports, and nothing else of it", () => {
    const box = install();
    writeFileSync(box.request, "0f8fad5b-d9cb-469f-a165-70867728950e\n--rollback\n");
    expect(box.run().status).toBe(0);
    expect(box.last()).toMatchObject({ state: "done", op: "0f8fad5b-d9cb-469f-a165-70867728950e" });
    expect(box.lastText()).not.toContain("rollback");
    const other = install();
    writeFileSync(other.request, "$(touch pwned)-xxxxxxxx\n");
    expect(other.run().status).toBe(0);
    expect(other.last()).not.toHaveProperty("op");
    expect(other.lastText()).not.toContain("touch");
  });

  it("writes a receipt for each operation id before it runs, and ignores a reused id with a rejected receipt", () => {
    const box = install({ updater: "recorder" });
    const receipt = () => readFileSync(join(box.state, "status", "receipt"), "utf8");
    writeFileSync(box.request, "req-0001-aaaa\n");
    expect(box.run().status).toBe(0);
    expect(receipt()).toMatch(/^op=req-0001-aaaa\nstate=accepted\nat=\d+\n$/);
    expect(box.last()).toMatchObject({ op: "req-0001-aaaa", state: "done" });
    const runs = box.argv().length;
    const lastRun = box.last()?.run;
    writeFileSync(box.request, "req-0001-aaaa\n");
    expect(box.run().status).toBe(0);
    expect(receipt()).toMatch(/^op=req-0001-aaaa\nstate=rejected\nreason=reused\nat=\d+\n$/);
    expect(box.argv().length).toBe(runs);
    expect(box.last()?.run).toBe(lastRun);
    expect(existsSync(box.request)).toBe(false);
    writeFileSync(box.request, "req-0002-bbbb\n");
    box.run();
    expect(receipt()).toMatch(/^op=req-0002-bbbb\nstate=accepted\n/);
  });

  it("claims the request with one rename and keeps it under its id, and does nothing when the server took it back first", () => {
    const box = install({ updater: "recorder" });
    writeFileSync(box.request, "req-0001-aaaa\n");
    expect(box.run().status).toBe(0);
    expect(existsSync(box.request)).toBe(false);
    expect(readFileSync(join(box.state, "claimed", "req-0001-aaaa"), "utf8")).toBe("req-0001-aaaa\n");
    const lost = install({ updater: "recorder" });
    expect(lost.run().status).toBe(0);
    expect(lost.argv()).toEqual([]);
    expect(existsSync(join(lost.state, "claimed"))).toBe(false);
    expect(existsSync(join(lost.state, "status", "receipt"))).toBe(false);
    const withdrawn = install({ updater: "recorder" });
    mkdirSync(join(withdrawn.state, "request", "withdrawn"));
    writeFileSync(join(withdrawn.state, "request", "withdrawn", "req-0002-bbbb"), "req-0002-bbbb\n");
    expect(withdrawn.run().status).toBe(0);
    expect(withdrawn.argv()).toEqual([]);
  });

  it("does not run, and leaves the request claimed with no receipt, when the receipt can't be written", () => {
    const box = install({ updater: "recorder" });
    mkdirSync(join(box.state, "status", "receipt"));
    writeFileSync(join(box.state, "status", "receipt", "keep"), "x");
    const before = box.lastText();
    writeFileSync(box.request, "req-0001-aaaa\n");
    box.run();
    expect(box.argv()).toEqual([]);
    expect(box.lastText()).toBe(before);
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(join(box.state, "claimed", "req-0001-aaaa"))).toBe(true);
  });

  it("answers a probe with an idle receipt that names the last operation, and runs no update", () => {
    const box = install({ updater: "recorder" });
    writeFileSync(box.request, "probe-0001-aaaa\nprobe\n");
    expect(box.run().status).toBe(0);
    expect(readFileSync(join(box.state, "status", "receipt"), "utf8")).toMatch(/^op=probe-0001-aaaa\nstate=idle\nkind=probe\nlast=\noutcome=updated\nat=\d+\n$/);
    expect(box.argv()).toEqual([]);
    expect(box.last()).toMatchObject({ run: 0 });
  });

  it("writes no receipt and runs nothing for a probe with no id or an invalid id, and keeps the receipt that is there", () => {
    const box = install({ updater: "recorder" });
    const receipt = join(box.state, "status", "receipt");
    const old = "op=old-0001-aaaa\nstate=rejected\nreason=reused\nat=1\n";
    writeFileSync(receipt, old);
    for (const bad of ["\nprobe\n", "bad id!\nprobe\n", "short\nprobe\n"]) {
      writeFileSync(box.request, bad);
      box.run();
      expect(readFileSync(receipt, "utf8"), JSON.stringify(bad)).toBe(old);
      expect(box.argv()).toEqual([]);
    }
  });

  it("gives no idle answer to a probe while an update holds its lock, whatever the last report says, and answers idle for a run that died", () => {
    const dead = install({ updater: "recorder" });
    writeFileSync(join(dead.state, "status", "last"), "run=1\nstate=running\nat=1\nran=1\n");
    writeFileSync(dead.request, "probe-0001-aaaa\nprobe\n");
    expect(dead.run().status).toBe(0);
    expect(readFileSync(join(dead.state, "status", "receipt"), "utf8")).toMatch(/^op=probe-0001-aaaa\nstate=idle\nkind=probe\n/);
    const locked = install({ updater: "recorder" });
    writeFileSync(join(locked.state, "status", "last"), "run=1\nstate=running\nat=1\nran=1\n");
    mkdirSync(join(locked.deploy, ".update", "lock"), { recursive: true });
    writeFileSync(join(locked.deploy, ".update", "lock", "pid"), String(process.pid));
    writeFileSync(locked.request, "probe-0001-aaaa\nprobe\n");
    expect(locked.run().status).toBe(0);
    expect(existsSync(join(locked.state, "status", "receipt"))).toBe(false);
    expect(locked.argv()).toEqual([]);
  });

  it("gives no idle answer to a probe while the lock of update.sh is held by another live process, and answers when the lock names a process that is gone", () => {
    const box = install({ updater: "recorder" });
    const holder = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      mkdirSync(join(box.deploy, ".update", "lock"), { recursive: true });
      writeFileSync(join(box.deploy, ".update", "lock", "pid"), String(holder.pid));
      writeFileSync(box.request, "probe-0001-aaaa\nprobe\n");
      expect(box.run().status).toBe(0);
      expect(existsSync(join(box.state, "status", "receipt"))).toBe(false);
      expect(box.argv()).toEqual([]);
    } finally {
      holder.kill();
    }
    writeFileSync(join(box.deploy, ".update", "lock", "pid"), "99999999");
    writeFileSync(box.request, "probe-0002-aaaa\nprobe\n");
    box.run();
    expect(readFileSync(join(box.state, "status", "receipt"), "utf8")).toMatch(/^op=probe-0002-aaaa\nstate=idle\n/);
  });

  it.skipIf(process.platform !== "linux").each([false, true])("lets an admin close a run that the runner left running, with an activity row first (asked from the app: %s)", async (asked) => {
    await verifyCloseOfCutOffRun(() => {
      const box = install({ updater: "recorder" });
      return {
        dir: box.state, request: box.request, install: "docker", run: () => void box.run(),
        crash: () => {
          const dies = `[ "\${3:-}" = --print-target ] && { echo "${NEW.refs[0]} 0.1.151"; exit 0; }\n${killRunnerSnippet("update-runner.sh", box.state)}`;
          for (const where of [box.deploy, box.state]) writeFileSync(join(where, "update.sh"), dies);
        },
      };
    }, asked);
  }, hostTimeout(180_000));

  it("does not follow a link as the request: no id in the reports, and its target is not created", () => {
    const box = install();
    const target = join(box.root, "root-would-create-this");
    symlinkSync(target, box.request);
    expect(box.run().status).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(box.last()).not.toHaveProperty("op");
    const linked = install();
    const real = join(linked.root, "real-request");
    writeFileSync(real, "0f8fad5b-d9cb-469f-a165-70867728950e\n");
    symlinkSync(real, linked.request);
    expect(linked.run().status).toBe(0);
    expect(linked.last()).not.toHaveProperty("op");
    expect(readFileSync(real, "utf8")).toBe("0f8fad5b-d9cb-469f-a165-70867728950e\n");
  });

  it("runs neither copy once the install's update.sh differs from root's (a git pull without --install), and says so", () => {
    const box = install({ updater: "recorder" });
    writeFileSync(join(box.deploy, "update.sh"), `touch "${join(box.root, "ran-the-folder-copy")}"\n`);
    box.ask();
    expect(box.last()).toMatchObject({ run: 1, result: "stale" });
    expect(box.argv()).toEqual([]);
    expect(existsSync(join(box.root, "ran-the-folder-copy"))).toBe(false);
    // A link in its place is not followed, and not run either.
    rmSync(join(box.deploy, "update.sh"));
    symlinkSync(join(box.state, "update.sh"), join(box.deploy, "update.sh"));
    box.ask();
    expect(box.last()).toMatchObject({ run: 2, result: "no-updater" });
    expect(box.argv()).toEqual([]);
  });

  it("removes a request that is a link or a folder without following it", () => {
    const box = install({ updater: "recorder" });
    const victim = join(box.root, "precious.txt");
    writeFileSync(victim, "keep me");
    symlinkSync(victim, box.request);
    box.run();
    expect(() => lstatSync(box.request)).toThrow();
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    expect(box.argv()).toEqual([`2:--dir ${box.deploy}:1`]);

    const folder = install({ updater: "recorder" });
    mkdirSync(join(folder.request, "nested"), { recursive: true });
    symlinkSync(victim, join(folder.request, "nested", "link"));
    folder.run();
    expect(existsSync(folder.request)).toBe(false);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
  });

  it("goes by the image's own label, never by the version the server says it runs", () => {
    // Newer than stable, claiming to be very old: asked for from the app, it is not "updated" down onto its newer data.
    const liar = install({ running: { ...NEXT, local: true, serves: "0.1.100" } });
    liar.ask();
    expect(liar.last()?.result).toBe("refused");
    expect(liar.fakeState().containers.seira.image).toBe(NEXT.id);
    expect(liar.copies()).toEqual([]);
    // Telling the truth, it is newer than stable, and nothing changes either.
    const newer = install({ running: { ...NEXT, local: true } });
    newer.ask();
    expect(newer.last()?.result).toBe("older");
    expect(newer.fakeState().containers.seira.image).toBe(NEXT.id);
    // A server that says it is newer than its image is not trusted for that either.
    const boaster = install({ running: { ...OLD, serves: "0.1.160" } });
    boaster.ask();
    expect(boaster.last()?.result).toBe("refused");
  });

  it("keeps a person's own copy of the data when the server asked, and the runner's two newest copies", () => {
    const box = install({ earlierCopy: true, runnerCopy: true });
    // A server that damaged its own data, then asked as soon as a new stable version was out.
    writeFileSync(join(box.fake, "volumes", "deploy_data", "the-last-good-data.txt"), "DAMAGED");
    box.ask();
    expect(box.last()?.result).toBe("updated");
    const made = box.copies().filter((name) => name !== EARLIER_COPY && name !== RUNNER_COPY);
    expect(made).toHaveLength(1);
    expect(box.fakeState().volumeLabels[made[0]!]).toContain("com.seira.by=runner");
    expect(readFileSync(join(box.fake, "volumes", made[0]!, "the-last-good-data.txt"), "utf8")).toBe("DAMAGED");
    // The good copy made before it survives this update, and the person's own copy any number of them.
    for (const kept of [RUNNER_COPY, EARLIER_COPY]) expect(readFileSync(join(box.fake, "volumes", kept, "the-last-good-data.txt"), "utf8"), kept).toBe("good");
    // One more: now two newer runner copies exist, so the oldest of the runner's goes. The person's stays.
    box.setStable(NEXT);
    box.ask({ SEIRA_RUNNER_GAP_S: "0" });
    expect(box.last()?.result).toBe("updated");
    expect(box.copies()).not.toContain(RUNNER_COPY);
    expect(box.copies()).toContain(EARLIER_COPY);
    expect(box.copies().filter((name) => name !== EARLIER_COPY)).toHaveLength(2);
  });

  it("keeps and drops the copies that an earlier version labelled like the current ones", () => {
    const box = install({ earlierCopy: true, runnerCopy: true, earlierLabels: true });
    box.ask();
    expect(box.last()?.result).toBe("updated");
    for (const kept of [RUNNER_COPY, EARLIER_COPY]) expect(box.copies(), kept).toContain(kept);
    box.setStable(NEXT);
    box.ask({ SEIRA_RUNNER_GAP_S: "0" });
    expect(box.last()?.result).toBe("updated");
    expect(box.copies()).not.toContain(RUNNER_COPY);
    expect(box.copies()).toContain(EARLIER_COPY);
  });

  it("never tries a stable image again after it rolled back from it, until a person runs update.sh or another is out", () => {
    const failing = { ...NEW, behaviour: "crashes", lastWords: "Error: cannot read the data" };
    const box = install({ stable: failing });
    box.ask({ SEIRA_RUNNER_GAP_S: "0" });
    expect(box.last()?.result).toBe("rolled-back");
    expect(box.copies()).toHaveLength(1);
    const pulls = box.calls().filter((call) => call.startsWith("pull")).length;
    for (let again = 0; again < 3; again += 1) {
      box.ask({ SEIRA_RUNNER_GAP_S: "0" });
      expect(box.last()).toMatchObject({ result: "not-retried", version: "0.1.151" });
    }
    // No more stops, copies or downloads: the server is left as the rollback left it.
    expect(box.copies()).toHaveLength(1);
    expect(box.calls().filter((call) => call.startsWith("pull")).length).toBe(pulls);
    expect(box.fakeState().containers.seira.image).toBe(OLD.id);
    // A person's own run lets the button try that version again.
    expect(box.blocked()).toBe(true);
    box.personRun();
    expect(box.blocked()).toBe(false);
    // Another stable image is tried at once.
    const fresh = install({ stable: failing });
    fresh.ask({ SEIRA_RUNNER_GAP_S: "0" });
    fresh.setStable(NEXT);
    fresh.ask({ SEIRA_RUNNER_GAP_S: "0" });
    expect(fresh.last()?.result).toBe("updated");
    expect(fresh.fakeState().containers.seira.image).toBe(NEXT.id);
    expect(fresh.blocked()).toBe(false);
  });

  it("answers a repeated request with nothing to do from its own record, without asking GitHub or the registry", () => {
    const box = install({ stable: OLD });
    box.ask({ SEIRA_RUNNER_IDLE_S: "300" });
    const before = box.calls().filter((call) => call.startsWith("pull")).length;
    for (let again = 0; again < 3; again += 1) box.ask({ SEIRA_RUNNER_IDLE_S: "300" });
    expect(box.last()).toMatchObject({ run: 4, result: "updated" });
    expect(box.calls().filter((call) => call.startsWith("pull")).length).toBe(before);
  });

  it("writes release=unknown before the server has ever started, then follows the image the server runs", () => {
    const box = install({ running: { ...OLD, label: "main" } });
    const state = box.fakeState();
    state.containers.seira = null;
    writeFileSync(join(box.fake, "state.json"), JSON.stringify(state));
    rmSync(join(box.state, "status", "runner"));
    const tools = rootTools(box.root);
    const sbin = join(box.root, "sbin");
    mkdirSync(join(box.root, "systemd"));
    const env = {
      PATH: `${tools.fakes}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: box.root, FAKE_DOCKER_DIR: box.fake, SEIRA_SBIN_DIR: sbin,
      SEIRA_SYSTEMD_DIR: join(box.root, "systemd"), SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy,
    };
    const installed = spawnSync("sh", [RUNNER, "--install", "--dir", box.deploy, "--user", "1000:1000", "--no-restart", "--trust-folder-owner"], { encoding: "utf8", env, timeout: 30_000 });
    expect(installed.status, installed.stdout + installed.stderr).toBe(0);
    expect(readFileSync(join(box.state, "status", "runner"), "utf8")).toContain("release=unknown\n");
    expect(box.runnerInfo()?.release).toBe(true);
    box.ask();
    expect(box.last()).toMatchObject({ result: "unreleased" });
    const started = box.fakeState();
    started.containers.seira = { id: "seira-9", image: OLD.id, status: "running", restarts: 0, started: "start-9" };
    writeFileSync(join(box.fake, "state.json"), JSON.stringify(started));
    box.run();
    expect(box.runnerInfo()?.release).toBe(false);
    const labelled = box.fakeState();
    labelled.images = labelled.images.map((image: Image) => (image.id === OLD.id ? { ...image, label: undefined } : image));
    writeFileSync(join(box.fake, "state.json"), JSON.stringify(labelled));
    box.run();
    expect(box.runnerInfo()?.release).toBe(true);
  });

  it("says a build of main is not one the app updates, and runs nothing", () => {
    const box = install({ running: { ...OLD, label: "main" } });
    box.ask();
    expect(box.last()).toMatchObject({ result: "unreleased" });
    expect(box.runnerInfo()).toMatchObject({ release: false });
    expect(box.calls().some((call) => call.startsWith("pull") || call.startsWith("compose stop"))).toBe(false);
  });

  it("lets a person's own run use links in the install's folder, as before", () => {
    const box = install();
    writeFileSync(join(box.root, "env-real"), "DOMAIN=seira.example.test\n");
    rmSync(join(box.deploy, ".env"));
    symlinkSync(join(box.root, "env-real"), join(box.deploy, ".env"));
    const done = box.personRun();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(box.fakeState().containers.seira.image).toBe(NEW.id);
    // The same link stops a run the server asked for.
    const asked = install();
    rmSync(join(asked.deploy, ".env"));
    symlinkSync(join(box.root, "env-real"), join(asked.deploy, ".env"));
    asked.ask();
    expect(asked.last()?.result).toBe("refused");
    expect(asked.fakeState().containers.seira.image).toBe(OLD.id);
  });

  it("runs nothing when the install's folder, or one above it, can be changed by others, and names that folder", () => {
    const box = install({ updater: "recorder" });
    const me = userInfo().username;
    const unsafe = (env: Record<string, string> = {}) => {
      box.ask(env);
      const last = readFileSync(join(box.state, "status", "last"), "utf8");
      return last.includes("result=unsafe") ? /^detail=(.*)$/m.exec(last)?.[1] ?? "" : null;
    };
    chmodSync(box.deploy, 0o775);
    // Group-writable by a shared group: refused, and the folder named with its owner, group and mode.
    expect(unsafe()).toBe(`${box.deploy} ${me}:staff 775`);
    // By the owner's own private group (umask 002 on Ubuntu and Fedora), or by root's group: fine.
    const passwd = `root:x:0:0::/root:/bin/sh\n${me}:x:1000:1000::/home/${me}:/bin/sh\nbob:x:1001:1001::/home/bob:/bin/sh`;
    expect(unsafe({ FAKE_GROUP: me, FAKE_GETENT: `${me}:x:1000:`, FAKE_PASSWD: passwd })).toBeNull();
    // Not when someone else has that group as their own, when the users can't be listed, or when it has no entry at all.
    expect(unsafe({ FAKE_GROUP: me, FAKE_GETENT: `${me}:x:1000:`, FAKE_PASSWD: `${passwd}\neve:x:1002:1000::/home/eve:/bin/sh` })).toBe(`${box.deploy} ${me}:${me} 775`);
    expect(unsafe({ FAKE_GROUP: me, FAKE_GETENT: `${me}:x:1000:` })).toBe(`${box.deploy} ${me}:${me} 775`);
    expect(unsafe({ FAKE_GROUP: me, FAKE_PASSWD: passwd })).toBe(`${box.deploy} ${me}:${me} 775`);
    expect(unsafe({ FAKE_GID: "0" })).toBeNull();
    // A group of the owner's name with someone else in it is not private.
    expect(unsafe({ FAKE_GROUP: me, FAKE_GETENT: `${me}:x:1000:${me},bob`, FAKE_PASSWD: passwd })).toBe(`${box.deploy} ${me}:${me} 775`);
    // World-writable never, whatever the group.
    chmodSync(box.deploy, 0o777);
    expect(unsafe({ FAKE_GROUP: me, FAKE_GETENT: `${me}:x:1000:`, FAKE_PASSWD: passwd })).toBe(`${box.deploy} ${me}:${me} 777`);
    chmodSync(box.deploy, 0o755);
    // A folder above it, open to all without the sticky bit: that folder is the one named.
    chmodSync(box.root, 0o777);
    expect(unsafe()).toBe(`${box.root} ${me}:staff 777`);
    chmodSync(box.root, 0o1777);
    expect(unsafe()).toBeNull();
    chmodSync(box.root, 0o700);
    // An untrusted owner is checked at every run too, not only at --install; one in the docker group is fine.
    rmSync(join(box.state, "trust"));
    expect(unsafe()).toBe(`${box.deploy} ${me}:staff 755`);
    expect(unsafe({ FAKE_GROUPS: "staff docker" })).toBeNull();
    const ran = box.argv().length;
    writeFileSync(join(box.state, "trust"), `dir=${box.deploy}\n`);
    expect(unsafe()).toBeNull();
    expect(box.argv()).toHaveLength(ran + 1);
  });

  it("says when there is no room for a copy of the data, apart from other refusals", () => {
    const box = install({ freeKb: 1024 });
    box.ask();
    expect(box.last()?.result).toBe("no-room");
    expect(box.lastText()).not.toContain("offer=");
    expect(box.fakeState().containers.seira.image).toBe(OLD.id);
  });

  it("removes only the confirmed backup and checks free space again before stopping the server", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    expect(box.update(token)).toMatchObject({ result: "updated", removed: "yes" });
    const calls = box.calls();
    const removed = calls.findIndex((call) => call === `volume rm ${OLD_RUNNER_COPY}` || call === `volume rm -- ${OLD_RUNNER_COPY}`);
    const stop = calls.indexOf("compose stop");
    expect(removed).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(removed);
    expect(calls.slice(removed + 1, stop).some((call) => call.includes("df -Pk /to"))).toBe(true);
    expect(box.copies()).not.toContain(OLD_RUNNER_COPY);
    expect(box.copies()).toHaveLength(3);
    for (const name of [EARLIER_COPY, RUNNER_COPY]) {
      expect(readFileSync(join(box.fake, "volumes", name, "the-last-good-data.txt"), "utf8")).toBe("good");
    }
    expect(box.fakeState().containers.seira).toMatchObject({ image: NEW.id, status: "running" });
  });

  it.each([
    ["create", { failVolumeCreate: true }],
    ["measure", { failMeasure: true }],
    ["journal", { blockBackupJournal: true, freeKb: 4096 * 1024 }],
  ] as const)("distinguishes a %s failure from low disk space", (storage, fault) => {
    const box = lowSpaceInstall();
    box.patch(fault);
    const report = box.update();
    expect(report).toMatchObject({ result: "refused", storage });
    expect(report).not.toHaveProperty("offer");
    box.expectRunning();
  });

  it.each([
    ["an attached backup", { inUse: true }],
    ["a backup on another disk", { device: 2 }],
    ["a backup with too little space to recover", { sizeKb: 128 * 1024 }],
    ["a volume with driver options", { options: 1 }],
  ] as const)("does not offer %s", (_, changes) => {
    const box = lowSpaceInstall();
    box.changeCopy(changes);
    const report = box.update();
    expect(report).toMatchObject({ result: "no-room", needed: "2150", free: "1500" });
    expect(report).not.toHaveProperty("offer");
    box.expectRunning();
  });

  it("withholds the offer if the copy would fit but a rollback would not", () => {
    const box = lowSpaceInstall();
    box.patch({ dataKb: 2000 * 1024 });
    box.changeCopy({ sizeKb: 2000 * 1024 });
    const report = box.update();
    expect(report.result).toBe("no-room");
    expect(report).not.toHaveProperty("offer");
    box.expectRunning();
  });

  it("withholds the offer if the separate data disk cannot hold a restore", () => {
    const box = lowSpaceInstall();
    box.patch({ dataDevice: 2, dataFreeKb: 100 * 1024 });
    const report = box.update();
    expect(report.result).toBe("no-room");
    expect(report).not.toHaveProperty("offer");
    box.expectRunning();
  });

  it("protects manual backups, the last recovery point and backups from another project on the same data volume", () => {
    const box = lowSpaceInstall();
    const { volumeLabels } = box.fakeState();
    volumeLabels[OLD_RUNNER_COPY] = volumeLabels[OLD_RUNNER_COPY].map((label: string) => label.replace("project=deploy", "project=other"));
    box.patch({ volumeLabels });
    const report = box.update();
    expect(report.result).toBe("no-room");
    expect(report).not.toHaveProperty("offer");
    box.expectRunning();
  });

  it("keeps a volume that Docker reused for the new backup name", () => {
    const box = lowSpaceInstall();
    box.patch({ reuseVolume: true });
    expect(box.update()).toMatchObject({ result: "refused", storage: "create" });
    expect(Object.values(box.fakeState().volumeLabels)).toContainEqual(["purpose=other"]);
    expect(box.calls().some((call) => call.startsWith("volume rm") || call === "compose stop")).toBe(false);
  });

  it("keeps the recorded recovery point when an incomplete volume has a newer name", () => {
    const box = lowSpaceInstall();
    box.patch({ failVolumeInspect: true });
    expect(box.update()).toMatchObject({ result: "refused", storage: "create" });
    expect(box.copies()).toHaveLength(4);
    box.patch({ failVolumeInspect: false, freeKb: 4096 * 1024 });
    expect(box.update()).toMatchObject({ result: "updated" });
    expect(box.copies()).toHaveLength(3);
    expect(box.copies()).toContain(RUNNER_COPY);
    expect(box.copies()).toContain(EARLIER_COPY);
  });

  it("keeps the previous backup when the journal cannot record the swap", () => {
    const box = lowSpaceInstall();
    box.patch({ blockJournal: true, freeKb: 4096 * 1024 });
    expect(box.update()).toMatchObject({ result: "refused", storage: "journal" });
    expect(box.fakeState().containers.seira).toMatchObject({ image: OLD.id, status: "running" });
    expect(box.calls().some((call) => call.startsWith("volume rm"))).toBe(false);
    expect(readFileSync(box.previous, "utf8")).toContain(`backup=${RUNNER_COPY}\n`);
  });

  it("protects the older copy if the recorded backup identity does not match", () => {
    const box = lowSpaceInstall();
    writeFileSync(box.previous, `nonce=${"a".repeat(32)}\n`, { flag: "a" });
    expect(box.update().offer).toBeUndefined();
    box.expectRunning();
  });

  it("cancels early backup removal when free space has increased", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    box.patch({ freeKb: 5000 * 1024 });
    expect(box.update(token)).toMatchObject({ result: "refused", storage: "changed" });
    box.expectRunning();
  });

  it("rejects a replacement volume with the same name after confirmation", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    box.changeCopy({ created: "2026-10-31T00:00:01Z" });
    expect(box.update(token)).toMatchObject({ result: "refused", storage: "changed" });
    box.expectRunning();
  });

  it("keeps every backup on a second ordinary request and invalidates the first offer", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    expect(box.offer()).not.toBe(token);
    expect(box.update(token)).toMatchObject({ result: "refused", storage: "changed" });
    box.expectRunning();
  });

  it("refuses an offer older than fifteen minutes", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    const expired = Math.floor(Date.now() / 1000) - 901;
    writeFileSync(join(box.state, "status", "last"), box.lastText().replace(/^at=\d+$/m, `at=${expired}`));
    expect(box.update(token)).toMatchObject({ result: "refused", storage: "changed" });
    box.expectRunning();
  });

  it("refuses to delete a backup when the host loses the previous update record", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    rmSync(box.previous);
    expect(box.update(token)).toMatchObject({ result: "refused", storage: "changed" });
    expect(box.calls()).not.toContain("compose stop");
    expect(box.copies()).toEqual([OLD_RUNNER_COPY, EARLIER_COPY, RUNNER_COPY]);
  });

  it("leaves the server running if Docker cannot remove the confirmed backup", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    box.changeCopy({ failRemove: true });
    expect(box.update(token)).toMatchObject({ result: "refused", storage: "remove" });
    box.expectRunning();
  });

  it("reports the removal and stops the update if it freed too little space", () => {
    const box = lowSpaceInstall();
    const token = box.offer();
    box.changeCopy({ reclaimedKb: 128 * 1024 });
    expect(box.update(token)).toMatchObject({ result: "no-room", removed: "yes", free: "1628" });
    expect(box.last()).toMatchObject({ space: { freeMiB: 1628 }, backupRemoved: true });
    expect(box.calls()).not.toContain("compose stop");
    expect(box.copies()).toEqual([EARLIER_COPY, RUNNER_COPY]);
    expect(readFileSync(box.previous, "utf8")).toContain(`backup=${RUNNER_COPY}\n`);
  });

  it("checks a remembered answer again when the server knows of a newer version, asking only GitHub", () => {
    const box = install({ stable: OLD });
    box.ask({ SEIRA_RUNNER_IDLE_S: "300" });
    const pulls = () => box.calls().filter((call) => call.startsWith("pull")).length;
    const before = pulls();
    // Still the same stable image: the remembered answer stands, nothing is pulled.
    writeFileSync(join(box.state, "request", "fresh"), "");
    box.ask({ SEIRA_RUNNER_IDLE_S: "300" });
    expect(box.last()).toMatchObject({ result: "updated", version: "0.1.150" });
    expect(pulls()).toBe(before);
    expect(existsSync(join(box.state, "request", "fresh"))).toBe(false);
    // A newer one is out: it is taken at once.
    box.setStable(NEW);
    box.ask({ SEIRA_RUNNER_IDLE_S: "300" });
    expect(box.last()?.result).toBe("updated");
    expect(box.fakeState().containers.seira.image).toBe(OLD.id);
    writeFileSync(join(box.state, "request", "fresh"), "");
    box.ask({ SEIRA_RUNNER_IDLE_S: "300" });
    expect(box.fakeState().containers.seira.image).toBe(NEW.id);
  });

  it("writes nothing through a .update that is a link", () => {
    const box = install();
    const elsewhere = join(box.root, "elsewhere");
    mkdirSync(elsewhere, { mode: 0o755 });
    symlinkSync(elsewhere, join(box.deploy, ".update"));
    box.ask();
    expect(box.last()?.result).toBe("refused");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(statSync(elsewhere).mode & 0o777).toBe(0o755);
    expect(box.fakeState().containers.seira.image).toBe(OLD.id);
  });

  it("lets runs that change nothing pass freely, and keeps updates that change something four minutes apart", () => {
    const box = install({ stable: OLD });
    // A hostile requester's runs while there is nothing to update to: they stop nothing, and use up no gap. Each one is a
    // whole run of update.sh (IDLE_S is 0 here), so two show a run after one that changed nothing goes ahead as well as three.
    for (let at = 1; at <= 2; at += 1) {
      box.ask();
      expect(box.last()).toMatchObject({ run: at, result: "updated" });
    }
    expect(box.fakeState().containers.seira.id).toBe("seira-1");
    box.setStable(NEW);
    box.ask();
    expect(box.last()).toMatchObject({ run: 3, result: "updated" });
    expect(box.fakeState().containers.seira.image).toBe(NEW.id);
    // The run that changed something counts: the next one with something to change waits for the gap.
    box.setStable(NEXT);
    box.ask();
    expect(box.last()).toMatchObject({ run: 4, result: "too-soon" });
    expect(box.fakeState().containers.seira.image).toBe(NEW.id);
    // Four minutes by the runner's own record, not by waiting: that update dated 230 seconds back still waits, 250 back
    // goes ahead (the seconds either side leave room for the clock to tick between here and the run).
    const ranAgo = (seconds: number) => writeFileSync(join(box.state, "status", "last"), box.lastText().replace(/^ran=\d+$/m, `ran=${Math.floor(Date.now() / 1000) - seconds}`));
    ranAgo(230);
    box.ask();
    expect(box.last()).toMatchObject({ run: 5, result: "too-soon" });
    expect(box.fakeState().containers.seira.image).toBe(NEW.id);
    ranAgo(250);
    box.ask();
    expect(box.last()).toMatchObject({ run: 6, result: "updated" });
    expect(box.fakeState().containers.seira.image).toBe(NEXT.id);
  });

  it("spaces even cheap runs QUIET_S apart, waiting rather than refusing", () => {
    const box = install({ updater: "recorder" });
    box.ask({ SEIRA_RUNNER_QUIET_S: "2" });
    const started = Date.now();
    box.ask({ SEIRA_RUNNER_QUIET_S: "2", SEIRA_RUNNER_GAP_S: "0" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(box.argv()).toHaveLength(2);
  });

  it("puts the old version back when the new one is not healthy, and says so", () => {
    const box = install({ stable: { ...NEW, behaviour: "crashes", lastWords: "Error: cannot read the data" } });
    box.ask();
    expect(box.last()?.result).toBe("rolled-back");
    expect(box.fakeState().containers.seira).toMatchObject({ image: OLD.id, status: "running" });
  });

  it("does nothing while the owner's policy holds updates, and says the hold again whenever systemd runs it", () => {
    const box = install({ updater: "recorder" });
    writeFileSync(box.policy, '{ "jobs": ["status"], "updates" : "hold" }');
    box.run();
    expect(box.runnerInfo()).toMatchObject({ held: true });
    box.ask();
    expect(box.argv()).toEqual([]);
    expect(box.last()).toMatchObject({ run: 1, result: "held" });
    expect(existsSync(box.request)).toBe(false);
    writeFileSync(box.policy, "{}");
    box.run();
    expect(box.runnerInfo()).toMatchObject({ held: false });
  });

  it("says when root's folder has no update.sh", () => {
    const box = install({ updater: "recorder" });
    rmSync(join(box.state, "update.sh"));
    box.ask();
    expect(box.last()).toMatchObject({ run: 1, result: "no-updater" });
  });

  it("--install makes root's folder with the right owners and modes, copies update.sh into it, and --remove takes it all away", () => {
    const box = install();
    rmSync(box.state, { recursive: true });
    const tools = rootTools(box.root);
    const sbin = join(box.root, "sbin");
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    // The reviewer's attack: a temporary file planted as a link beside the override. Nothing is written through it.
    const victim = join(box.root, "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(box.deploy, "docker-compose.override.yml.tmp"));
    const env = {
      PATH: `${tools.fakes}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, FAKE_DOCKER_DIR: box.fake, SEIRA_SBIN_DIR: sbin, SEIRA_SYSTEMD_DIR: systemd,
      SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy, SEIRA_STABLE_URL: "file:///srv/stable.json", SEIRA_UPDATE_WAIT_S: "300; rm -rf /",
      SEIRA_NEWEST_URL: "https://example.test/%2e%2e",
    };
    // Its folder is the test's user's, who cannot run Docker: refused unless asked, said why.
    const refused = spawnSync("sh", [RUNNER, "--install", "--dir", box.deploy, "--no-restart"], { encoding: "utf8", env, timeout: 30_000 });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("who cannot run Docker. Whoever owns it can change what root runs");
    expect(existsSync(box.state)).toBe(false);
    chmodSync(box.deploy, 0o777);
    const writable = spawnSync("sh", [RUNNER, "--install", "--dir", box.deploy, "--no-restart"], { encoding: "utf8", env: { ...env, FAKE_GROUPS: "staff docker" }, timeout: 30_000 });
    expect(writable.status).toBe(1);
    expect(writable.stderr).toContain(`${box.deploy} (${userInfo().username}:staff 777) can be changed by someone other than root and the owner of ${box.deploy}`);
    chmodSync(box.deploy, 0o755);
    const done = spawnSync("sh", [RUNNER, "--install", "--dir", box.deploy, "--no-restart"], { encoding: "utf8", env: { ...env, FAKE_GROUPS: "staff docker" }, timeout: 30_000 });
    expect(done.status, done.stdout + done.stderr).toBe(0);
    // The request folder's owner is the data's owner on the host, never what the container says.
    const data = statSync(join(box.fake, "volumes", "deploy_data"));
    const owner = `${data.uid} -g ${data.gid}`;
    expect(tools.log()).toContain(`install -d -m 0755 -o 0 -g 0 ${box.state} ${join(box.state, "status")}`);
    expect(tools.log()).toContain(`install -d -m 0700 -o ${owner} ${join(box.state, "request")}`);
    expect(box.calls().some((call) => call.startsWith("compose exec"))).toBe(false);
    const mode = (path: string) => statSync(path).mode & 0o777;
    expect([mode(box.state), mode(join(box.state, "status")), mode(join(box.state, "request"))]).toEqual([0o755, 0o755, 0o700]);
    for (const file of ["runner", "last"]) expect(mode(join(box.state, "status", file)), file).toBe(0o644);
    expect(mode(join(box.state, "update.sh"))).toBe(0o755);
    expect(readFileSync(join(box.state, "update.sh"), "utf8")).toBe(readFileSync(join(DEPLOY, "update.sh"), "utf8"));
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(readFileSync(join(systemd, "seira-update.path"), "utf8")).toContain(`PathExists=${box.state}/request/request\nPathChanged=${box.policy}\nPathChanged=${box.deploy}/.env\n`);
    const service = readFileSync(join(systemd, "seira-update.service"), "utf8");
    expect(service).toContain(`ExecStart=${sbin}/seira-update-runner`);
    // Root's settings at the install, and only plain values: one that is not is left out, `%` included (systemd expands it).
    expect(service).toContain(`Environment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=file:///srv/stable.json\n`);
    expect(readFileSync(join(sbin, "seira-update-runner"), "utf8")).toBe(readFileSync(RUNNER, "utf8"));
    expect(tools.log()).toContain("systemctl enable --now seira-update.path");
    expect(box.runnerInfo()).toEqual({ layout: "compose", dir: box.deploy, held: false, release: true, ops: true, probe: true, cleanup: true, clone: true });
    // One install per server: another folder is refused while this one has the button.
    const other = join(box.root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "docker-compose.yml"), "services: {}\n");
    copyFileSync(join(DEPLOY, "update.sh"), join(other, "update.sh"));
    const second = spawnSync("sh", [RUNNER, "--install", "--dir", other, "--user", "1000:1000", "--no-restart", "--trust-folder-owner"], { encoding: "utf8", env, timeout: 30_000 });
    expect(second.status).toBe(1);
    expect(second.stderr).toContain(`already updates ${box.deploy}: one install per server`);
    const override = readFileSync(join(box.deploy, "docker-compose.override.yml"), "utf8");
    expect(override).toContain(`- ${box.state}/request:/run/seira-update/request\n`);
    expect(override).toContain(`- ${box.state}/status:/run/seira-update/status:ro\n`);
    expect(readFileSync(join(box.deploy, "docker-compose.yml"), "utf8")).toBe("services: {}\n");

    // --remove for another folder takes nothing away.
    const elsewhere = spawnSync("sh", [RUNNER, "--remove", "--dir", other], { encoding: "utf8", env, timeout: 30_000 });
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toContain(`updates ${box.deploy}, not ${other}, so nothing was removed`);
    expect(existsSync(join(box.state, "update.sh"))).toBe(true);
    expect(existsSync(join(systemd, "seira-update.path"))).toBe(true);
    const removed = spawnSync("sh", [RUNNER, "--remove", "--dir", box.deploy], { encoding: "utf8", env, timeout: 30_000 });
    expect(removed.status, removed.stdout + removed.stderr).toBe(0);
    for (const gone of [join(systemd, "seira-update.path"), join(systemd, "seira-update.service"), join(sbin, "seira-update-runner"),
      join(box.deploy, "docker-compose.override.yml"), box.state]) expect(existsSync(gone), gone).toBe(false);
    expect(existsSync(join(box.deploy, "update.sh"))).toBe(true);
  });

  it("--install never writes through a link, and leaves an override of the person's own alone", () => {
    const box = install();
    const tools = rootTools(box.root);
    mkdirSync(join(box.root, "systemd"));
    const env = {
      PATH: `${tools.fakes}:/usr/bin:/bin:/usr/sbin:/sbin`, SEIRA_SBIN_DIR: join(box.root, "sbin"), SEIRA_SYSTEMD_DIR: join(box.root, "systemd"),
      SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy,
    };
    const installRunner = () => spawnSync("sh", [RUNNER, "--install", "--dir", box.deploy, "--user", "1000:1000", "--no-restart", "--trust-folder-owner"], { encoding: "utf8", env, timeout: 30_000 });
    const victim = join(box.root, "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(box.deploy, "docker-compose.override.yml"));
    const linked = installRunner();
    expect(linked.status).toBe(1);
    expect(linked.stderr).toContain("is a link, so it was left alone");
    expect(readFileSync(victim, "utf8")).toBe("untouched");

    rmSync(join(box.deploy, "docker-compose.override.yml"));
    writeFileSync(join(box.deploy, "docker-compose.override.yml"), "services:\n  seira:\n    environment:\n      MINE: 1\n");
    const mine = installRunner();
    expect(mine.status).toBe(1);
    expect(mine.stderr).toContain("is yours, so it was left alone");
    expect(mine.stderr).toContain(`- ${box.state}/request:/run/seira-update/request`);
    expect(readFileSync(join(box.deploy, "docker-compose.override.yml"), "utf8")).toContain("MINE: 1");
  });

  it("--install holds the lock of update.sh: it stops for an update that runs or is starting, sets up nothing over an unfinished one, and no update copies the data while it restarts the server", () => {
    const box = install();
    rmSync(box.state, { recursive: true });
    const tools = rootTools(box.root);
    const sbin = join(box.root, "sbin");
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const tried = join(box.root, "update-during-restart");
    const probe = join(box.root, "probe");
    mkdirSync(probe);
    writeFileSync(join(probe, "docker"), `#!/bin/sh
if [ "$*" = "compose up -d --no-build" ] && [ ! -e "${tried}" ]; then
  bash "${box.deploy}/update.sh" --dir "${box.deploy}" >"${tried}" 2>&1
  echo "exit=$?" >>"${tried}"
fi
exec "${join(box.root, "bin", "docker")}" "$@"
`, { mode: 0o755 });
    const env = {
      PATH: `${probe}:${tools.fakes}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: box.root, FAKE_DOCKER_DIR: box.fake, FAKE_GROUPS: "staff docker",
      SEIRA_SBIN_DIR: sbin, SEIRA_SYSTEMD_DIR: systemd, SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy,
      SEIRA_STABLE_URL: `file://${join(box.root, "stable.json")}`, SEIRA_UPDATE_POLL_S: "0", SEIRA_UPDATE_ENGINE_WAIT_S: "1",
    };
    const setup = () => spawnSync("sh", [RUNNER, "--install", "--keep-settings", "--dir", box.deploy], { encoding: "utf8", env, timeout: 60_000 });
    const lock = join(box.deploy, ".update", "lock");
    const untouched = (label: string) => {
      expect(existsSync(box.state), label).toBe(false);
      expect(readdirSync(systemd), label).toEqual([]);
      expect(box.calls().some((call) => call.startsWith("compose up")), label).toBe(false);
    };

    const holder = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, "pid"), `${holder.pid}\n`);
      const busy = setup();
      expect(busy.status).toBe(1);
      expect(busy.stderr).toContain(`An update is running in ${box.deploy} (process ${holder.pid}). Wait for it to finish, then run this again.`);
      untouched("busy");
      expect(readFileSync(join(lock, "pid"), "utf8")).toBe(`${holder.pid}\n`);
    } finally {
      holder.kill();
    }

    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    const starting = setup();
    expect(starting.status).toBe(1);
    expect(starting.stderr).toContain(`An update is starting in ${box.deploy}. Wait for it to finish, then run this again.`);
    untouched("starting");
    expect(readdirSync(lock)).toEqual([]);

    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, past, past);
    writeFileSync(join(box.deploy, ".update", "journal"), "phase=backup\n");
    const unfinished = setup();
    expect(unfinished.status).toBe(1);
    expect(unfinished.stderr).toContain("An earlier update did not finish, so the button was not set up. Run ./update.sh first: it finishes or undoes that update. Then run this again.");
    untouched("unfinished");
    expect(existsSync(lock)).toBe(false);

    rmSync(join(box.deploy, ".update", "journal"));
    const done = setup();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.stdout).toContain("Restarting the server so it sees the button's folders...");
    const during = readFileSync(tried, "utf8");
    expect(during).toMatch(/^An update is already running here \(process \d+\)\. Wait for it to finish\.\n/);
    expect(during.trim().split("\n").at(-1)).toBe("exit=3");
    expect(box.calls().some((call) => call.includes("tar --no-recursion "))).toBe(false);
    expect(box.copies()).toEqual([]);
    expect(box.fakeState().containers.seira.image).toBe(OLD.id);
    expect(existsSync(lock)).toBe(false);
  });

  it("keeps an abandoned lock when flock is unavailable to the updater and installer", () => {
    const box = install();
    const tools = rootTools(box.root);
    const bin = join(box.root, "bin");
    for (const name of ["cat", "mkdir", "chmod", "rm", "sed", "head", "grep", "dirname", "find", "cut", "awk"]) {
      symlinkSync(existsSync(`/usr/bin/${name}`) ? `/usr/bin/${name}` : `/bin/${name}`, join(bin, name));
    }
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const lock = join(box.deploy, ".update", "lock");
    mkdirSync(lock, { recursive: true });
    const pid = join(lock, "pid");
    writeFileSync(pid, "99999999\n");
    const env = {
      PATH: `${tools.fakes}:${bin}`, HOME: box.root, FAKE_GROUPS: "staff docker", SEIRA_SYSTEMD_DIR: systemd,
      SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_SBIN_DIR: join(box.root, "sbin"), SEIRA_UPDATE_POLICY: box.policy,
    };
    const options = { encoding: "utf8" as const, env, timeout: 30_000 };
    const update = spawnSync("/bin/bash", [join(box.deploy, "update.sh"), "--dir", box.deploy, "--take-scripts"], options);
    expect(update.status, update.stdout + update.stderr).toBe(3);
    expect(update.stdout).toContain("Cannot recover the update lock without flock.");
    expect(readFileSync(pid, "utf8")).toBe("99999999\n");
    const setup = spawnSync("/bin/sh", [RUNNER, "--install", "--dir", box.deploy, "--user", "1000:1000"], options);
    expect(setup.status, setup.stdout + setup.stderr).toBe(1);
    expect(setup.stderr).toContain("Cannot recover the update lock without flock.");
    expect(readFileSync(pid, "utf8")).toBe("99999999\n");
    expect(readdirSync(systemd)).toEqual([]);
  });

  it("lets one caller at a time take over a lock left behind: --install waits while an update takes it over, then stops on that update", async () => {
    const box = install();
    rmSync(box.state, { recursive: true });
    const tools = rootTools(box.root);
    const sbin = join(box.root, "sbin");
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const lock = join(box.deploy, ".update", "lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), "999999\n");
    const slow = join(box.root, "slow");
    const paused = join(box.root, "paused");
    mkdirSync(slow);
    writeFileSync(join(slow, "rm"), `#!/bin/sh
case "$*" in *"/.update/lock") if [ ! -e "${paused}" ]; then : > "${paused}"; sleep 2; fi ;; esac
exec /bin/rm "$@"
`, { mode: 0o755 });
    const env = {
      PATH: `${slow}:${tools.fakes}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: box.root, FAKE_DOCKER_DIR: box.fake, FAKE_GROUPS: "staff docker",
      SEIRA_SBIN_DIR: sbin, SEIRA_SYSTEMD_DIR: systemd, SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy,
      SEIRA_STABLE_URL: `file://${join(box.root, "stable.json")}`, SEIRA_UPDATE_POLL_S: "0", SEIRA_UPDATE_WAIT_S: "120", SEIRA_UPDATE_ENGINE_WAIT_S: "1",
    };
    const finished = (child: ChildProcess) => new Promise<{ status: number | null; out: string }>((resolve) => {
      let out = "";
      child.stdout?.on("data", (chunk) => { out += chunk; });
      child.stderr?.on("data", (chunk) => { out += chunk; });
      child.on("close", (status) => resolve({ status, out }));
    });

    const update = spawn("bash", [join(box.deploy, "update.sh"), "--dir", box.deploy], { env, stdio: ["ignore", "pipe", "pipe"] });
    const updated = finished(update);
    const until = Date.now() + 30_000;
    while (!existsSync(paused)) {
      if (Date.now() > until) throw new Error("the update never reached the lock it takes over");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const setup = spawnSync("sh", [RUNNER, "--install", "--keep-settings", "--dir", box.deploy], { encoding: "utf8", env, timeout: 60_000 });
    expect(setup.status, setup.stdout + setup.stderr).toBe(1);
    expect(setup.stderr).toContain(`An update is running in ${box.deploy} (process ${update.pid}). Wait for it to finish, then run this again.`);
    expect(readdirSync(systemd)).toEqual([]);
    expect(existsSync(join(sbin, "seira-update-runner"))).toBe(false);

    const done = await updated;
    expect(done.status, done.out).toBe(0);
    expect(done.out).toContain("Updated from 0.1.150 to 0.1.151.");
    expect(box.copies()).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
  });

  it("the app's setup command sets the button up again from a plain shell with its feed and its trust, and replaces nothing for a runner that cannot keep them", () => {
    const box = install();
    const tools = rootTools(box.root);
    // The installer's folder, with the scripts of an earlier release in it and in root's folder.
    writeFileSync(join(box.deploy, "compose.yaml"), "# Written by Seira's installer (deploy/install.sh)\nname: deploy\nservices: {}\n");
    rmSync(join(box.deploy, "docker-compose.yml"));
    const earlier = "#!/bin/sh\n# 0.1.140\n";
    for (const name of ["update.sh", "update-runner.sh"]) writeFileSync(join(box.deploy, name), earlier, { mode: 0o755 });
    writeFileSync(join(box.state, "update.sh"), earlier);
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const feed = "https://feed.example.test/stable.json";
    const service = join(systemd, "seira-update.service");
    writeFileSync(service, `[Service]\nType=oneshot\nEnvironment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=${feed}\n`);
    // Two release tags: 0.1.151's runner keeps the settings, 0.1.149's does not know --keep-settings.
    const fed = join(box.root, "fed");
    const recorder = `[ "\${1:-}" = --take-scripts ] && exit 0\n[ "\${3:-}" = --print-target ] && { echo "${NEW.refs[0]} 0.1.151"; exit 0; }\nprintf '%s\\n' "$*:\${SEIRA_STABLE_URL:-}" >> "${fed}"\n`;
    const releases = join(box.root, "releases");
    const runnerText = readFileSync(RUNNER, "utf8");
    const tag = (version: string, runner: string) => {
      mkdirSync(join(releases, `v${version}`, "deploy"), { recursive: true });
      writeFileSync(join(releases, `v${version}`, "deploy", "update.sh"), recorder);
      writeFileSync(join(releases, `v${version}`, "deploy", "update-runner.sh"), runner);
    };
    tag("0.1.151", runnerText);
    tag("0.1.149", runnerText.replace(/^.*--keep-settings\).*\n/m, ""));
    // The host: sudo runs the command as it is, and curl reads the tags from the folder above.
    const host = join(box.root, "host");
    mkdirSync(host);
    writeFileSync(join(host, "sudo"), '#!/bin/sh\nexec "$@"\n');
    writeFileSync(join(host, "curl"), `#!/bin/sh
for arg; do
  shift
  case "$arg" in
    https://raw.githubusercontent.com/seira-bot/seira/*) arg="file://${releases}/\${arg#https://raw.githubusercontent.com/seira-bot/seira/}" ;;
    *://*) exit 6 ;;
  esac
  set -- "$@" "$arg"
done
exec /usr/bin/curl "$@"
`);
    for (const name of ["sudo", "curl"]) chmodSync(join(host, name), 0o755);
    // A plain shell: where root's files go on this test's host, and no setting of the button.
    const shell = {
      PATH: `${host}:${tools.fakes}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: box.root, FAKE_DOCKER_DIR: box.fake,
      SEIRA_SBIN_DIR: join(box.root, "sbin"), SEIRA_SYSTEMD_DIR: systemd, SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy,
    };
    const setup = (version: string) => spawnSync("sh", ["-c", dockerRunnerSetup(box.deploy, "installer", version)], { encoding: "utf8", env: shell, timeout: 30_000 });

    const refused = setup("0.1.149");
    expect(refused.status).not.toBe(0);
    for (const name of ["update.sh", "update-runner.sh"]) expect(readFileSync(join(box.deploy, name), "utf8"), name).toBe(earlier);
    expect(readFileSync(join(box.state, "update.sh"), "utf8")).toBe(earlier);
    expect(readFileSync(service, "utf8")).toContain(` SEIRA_STABLE_URL=${feed}\n`);

    const done = setup("0.1.151");
    expect(done.status, done.stdout + done.stderr).toBe(0);
    for (const copy of [join(box.deploy, "update.sh"), join(box.state, "update.sh")]) expect(readFileSync(copy, "utf8"), copy).toBe(recorder);
    for (const copy of [join(box.deploy, "update-runner.sh"), join(box.root, "sbin", "seira-update-runner")]) expect(readFileSync(copy, "utf8"), copy).toBe(runnerText);
    expect(readdirSync(box.deploy).filter((name) => name.endsWith(".new"))).toEqual([]);
    const unit = readFileSync(service, "utf8");
    expect(unit).toContain(`Environment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=${feed}\n`);
    expect(readFileSync(join(box.state, "trust"), "utf8")).toBe(`dir=${box.deploy}\n`);

    // systemd starts the button with the unit's settings: the owner check passes on the trust, and update.sh gets the feed.
    const settings = Object.fromEntries((/^Environment=(.*)$/m.exec(unit)?.[1] ?? "").split(" ").filter((pair) => pair.startsWith("SEIRA_"))
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    writeFileSync(box.request, "8d0c6a4e-0000-4000-8000-000000000000\n");
    box.run(settings);
    expect(existsSync(fed) ? readFileSync(fed, "utf8") : "").toBe(`--dir ${box.deploy}:${feed}\n`);
  });

  it("the app's setup command has a checkout with an earlier runner pull the current one first, sets a current one up again without a pull, and keeps the button's feed and trust", () => {
    const box = install();
    const tools = rootTools(box.root);
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const feed = "https://feed.example.test/stable.json";
    const service = join(systemd, "seira-update.service");
    writeFileSync(service, `[Service]\nType=oneshot\nEnvironment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=${feed}\n`);
    // The checkout and root's folder have the scripts of a release whose runner does not know --keep-settings; the
    // checkout's upstream has the current ones.
    const runnerText = readFileSync(RUNNER, "utf8");
    const earlier = "#!/bin/sh\n# 0.1.140\n";
    writeFileSync(join(box.deploy, "update.sh"), earlier);
    writeFileSync(join(box.deploy, "update-runner.sh"), runnerText.replace(/^.*--keep-settings\).*\n/m, ""));
    for (const name of ["update.sh", "update-runner.sh"]) chmodSync(join(box.deploy, name), 0o755);
    writeFileSync(join(box.state, "update.sh"), earlier);
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=Seira test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], {
        cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: box.root, GIT_CONFIG_NOSYSTEM: "1" },
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git(box.deploy, "init", "-q");
    git(box.deploy, "add", "update.sh", "update-runner.sh", "docker-compose.yml");
    git(box.deploy, "commit", "-qm", "0.1.140");
    const upstream = join(box.root, "upstream");
    git(box.root, "clone", "-q", box.deploy, upstream);
    const fed = join(box.root, "fed");
    const recorder = `[ "\${1:-}" = --take-scripts ] && exit 0\n[ "\${3:-}" = --print-target ] && { echo "${NEW.refs[0]} 0.1.151"; exit 0; }\nprintf '%s\\n' "$*:\${SEIRA_STABLE_URL:-}" >> "${fed}"\n`;
    writeFileSync(join(upstream, "update.sh"), recorder);
    writeFileSync(join(upstream, "update-runner.sh"), runnerText);
    git(upstream, "commit", "-qam", "0.1.151");
    git(box.deploy, "remote", "add", "origin", upstream);
    git(box.deploy, "fetch", "-q", "origin");
    git(box.deploy, "branch", "-q", `--set-upstream-to=origin/${git(box.deploy, "rev-parse", "--abbrev-ref", "HEAD")}`);
    const host = join(box.root, "host");
    mkdirSync(host);
    writeFileSync(join(host, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    const shell = {
      PATH: `${host}:${tools.fakes}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: box.root, FAKE_DOCKER_DIR: box.fake,
      SEIRA_SBIN_DIR: join(box.root, "sbin"), SEIRA_SYSTEMD_DIR: systemd, SEIRA_UPDATE_STATE_DIR: box.state, SEIRA_UPDATE_POLICY: box.policy,
    };
    const setup = () => spawnSync("sh", ["-c", dockerRunnerSetup(box.deploy, "compose", "0.1.151")], { encoding: "utf8", env: shell, timeout: 30_000 });

    // A pull that fails stops the command before the runner changes anything.
    git(box.deploy, "remote", "set-url", "origin", join(box.root, "gone"));
    expect(setup().status).not.toBe(0);
    expect(readFileSync(join(box.state, "update.sh"), "utf8")).toBe(earlier);
    expect(existsSync(join(box.root, "sbin", "seira-update-runner"))).toBe(false);
    expect(readFileSync(service, "utf8")).toContain(` SEIRA_STABLE_URL=${feed}\n`);

    git(box.deploy, "remote", "set-url", "origin", upstream);
    const done = setup();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    for (const copy of [join(box.deploy, "update-runner.sh"), join(box.root, "sbin", "seira-update-runner")]) expect(readFileSync(copy, "utf8"), copy).toBe(runnerText);
    expect(readFileSync(join(box.state, "update.sh"), "utf8")).toBe(recorder);
    const unit = readFileSync(service, "utf8");
    expect(unit).toContain(`Environment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=${feed}\n`);
    expect(readFileSync(join(box.state, "trust"), "utf8")).toBe(`dir=${box.deploy}\n`);

    const settings = Object.fromEntries((/^Environment=(.*)$/m.exec(unit)?.[1] ?? "").split(" ").filter((pair) => pair.startsWith("SEIRA_"))
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    writeFileSync(box.request, "8d0c6a4e-0000-4000-8000-000000000000\n");
    box.run(settings);
    expect(existsSync(fed) ? readFileSync(fed, "utf8") : "").toBe(`--dir ${box.deploy}:${feed}\n`);

    // A checkout at a tag, with no upstream: its runner knows --keep-settings, so the command runs it without a pull.
    git(box.deploy, "checkout", "-q", "--detach");
    git(box.deploy, "remote", "remove", "origin");
    rmSync(join(box.root, "sbin", "seira-update-runner"));
    const repaired = setup();
    expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
    expect(readFileSync(join(box.root, "sbin", "seira-update-runner"), "utf8")).toBe(runnerText);
    expect(readFileSync(service, "utf8")).toContain(`Environment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=${feed}\n`);
    expect(readFileSync(join(box.state, "trust"), "utf8")).toBe(`dir=${box.deploy}\n`);
  });
});
