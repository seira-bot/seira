// deploy/service-update-runner.sh, the host side of the Update server button for an npm install that runs as a systemd
// service. systemd, runuser, npm and the server are stand-ins; tar, gzip, find and the files are real. The requester is
// treated as hostile: anything running as the server's user can leave the request.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import { LEGACY_APP_NAME } from "../../electron/legacy-names.mjs";
import { HELD_FORMAT } from "../../server/data-format.ts";
import { parseRun, parseRunner } from "../../server/server-update.ts";
import { hostTimeout } from "../../server/testing/host-timeout.ts";
import { killRunnerSnippet, verifyCloseOfCutOffRun } from "./close-audit.ts";

const RUNNER = join(import.meta.dirname, "..", "..", "deploy", "service-update-runner.sh");
const PACKAGE = "@seira-bot/seira";
const OLD = "0.1.250";
const NEW = "0.1.251";
const PORT = "18999";
/** The name that Seira v0.1.181 and older give in their health answer and under /.well-known/. */
const OLD_NAME = LEGACY_APP_NAME;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function executable(path: string, text: string) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/** A host with Seira `running` installed by npm under a service user, and root's folder as --install leaves it. */
function host(options: { running?: string; latest?: string; stable?: string; ownsNode?: boolean; user?: string; oldNames?: boolean } = {}) {
  const running = options.running ?? OLD;
  const root = mkdtempSync(join(tmpdir(), "seira-service-runner-"));
  dirs.push(root);
  const fakes = join(root, "fakes");
  const tools = join(root, "tools");
  const prefix = join(root, "prefix");
  const pkg = join(prefix, "lib", "node_modules", PACKAGE);
  const data = join(root, "data");
  const state = join(root, "state");
  const backups = join(root, "backups");
  const registry = join(root, "registry");
  const node = join(tools, "bin", "node");
  for (const dir of [fakes, join(tools, "bin"), join(tools, "lib", "node_modules", "npm", "bin"), pkg, join(data, "workspaces"), join(state, "status"), join(state, "request"), join(registry, PACKAGE), join(root, "home"), join(root, "sbin"), join(root, "systemd")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE, version: running, dependencies: { a: "1.0.0" } }));
  writeFileSync(join(pkg, "cli.js"), "");
  writeFileSync(join(data, "config.json"), '{"profile":"before"}\n');
  writeFileSync(join(data, "workspaces", "big"), "kept out of the copy\n");
  writeFileSync(join(tools, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "");
  const setLatest = (version: string) => writeFileSync(join(registry, PACKAGE, "latest"), JSON.stringify({ name: PACKAGE, dist: { version: "9.9.9" }, version }));
  setLatest(options.latest ?? NEW);
  for (const version of [OLD, NEW]) writeFileSync(join(registry, PACKAGE, version), JSON.stringify({ name: PACKAGE, version }));
  if (options.stable) writeFileSync(join(root, "stable.json"), JSON.stringify({ version: options.stable, releaseUrl: "x" }));

  const uid = process.getuid!();
  const serviceUid = options.ownsNode ? uid : uid + 1;
  const user = options.user ?? "seira";
  writeFileSync(join(root, "unit.props"), [
    "LoadState=loaded", `User=${user}`,
    `ExecStart={ path=${node} ; argv[]=${node} ${join(pkg, "cli.js")} serve --port ${PORT} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`,
    `Environment=HOME=${join(root, "home")} SEIRA_DATA_DIR=${data} PATH=/usr/bin:/bin`, "",
  ].join("\n"));

  const log = join(root, "calls.log");
  // Root's tools without root: `id` says 0 for the caller and names the service user, `install` leaves owners alone,
  // `runuser` runs the command as the test's user, and `systemctl` runs a server that is only a file: `active` holds the
  // version it started as, and `broken-<version>` makes that version never answer.
  executable(join(fakes, "id"), `#!/bin/sh
case "$1 $#" in "-u 1") echo 0 ;; "-u 2") echo ${serviceUid} ;; "-g 2" | "-G 2") echo ${process.getgid!() + 1} ;; *) echo 0 ;; esac
`);
  executable(join(fakes, "install"), `#!/bin/sh
echo "install $*" >> "${log}"
args=""
while [ $# -gt 0 ]; do case "$1" in -o|-g) shift ;; *) args="$args $1" ;; esac; shift; done
exec /usr/bin/install $args
`);
  executable(join(fakes, "runuser"), `#!/bin/sh
[ "$1" = -u ] || exit 9
echo "runuser $2" >> "${log}"
shift 2
[ "$1" = -- ] && shift
exec "$@"
`);
  executable(join(fakes, "systemctl"), `#!/bin/sh
echo "systemctl $*" >> "${log}"
case "$1" in
  show)
    case "$*" in
      *--value*) case "$*" in *ProtectSystem*) cat "${root}/protect" 2>/dev/null || echo no ;; *NRestarts*) echo 0 ;; *) echo ;; esac ;;
      *) cat "${root}/unit.props" ;;
    esac ;;
  is-active) [ -f "${root}/active" ]; exit $? ;;
  stop)
    [ -e "${root}/stuck-$(cat "${root}/active" 2>/dev/null)" ] && exit 1
    rm -f "${root}/active" ;;
  start)
    version=$(sed -n 's/.*"version":"\\([0-9.]*\\)".*/\\1/p' "${join(pkg, "package.json")}")
    echo "$version" > "${root}/active"
    echo "$version" > "${data}/seen-$version"
    if [ -f "${root}/record-$version" ]; then cp "${root}/record-$version" "${data}/clone-move.json"; fi ;;
esac
exit 0
`);
  executable(join(fakes, "curl"), `#!/bin/sh
for arg in "$@"; do url=$arg; done
case "$url" in
  http://127.0.0.1:${PORT}/*)
    [ -f "${root}/active" ] || exit 7
    version=$(cat "${root}/active")
    [ -e "${root}/broken-$version" ] && exit 7
    case "$url" in
      */api/health) echo '{"app":"${options.oldNames ? OLD_NAME : "seira"}"}' ;;
      */api/health/engines) echo '{"engines":1}' ;;
      */.well-known/${options.oldNames ? OLD_NAME : "seira"}/environment) echo "{\\"environmentId\\":\\"e\\",\\"server\\":{\\"version\\":\\"9.9.9\\"},\\"version\\":\\"$version\\"}" ;;
      *) exit 22 ;;
    esac ;;
  *) exec /usr/bin/curl "$@" ;;
esac
`);
  // npm, as the service user: what it was asked and with which environment, then the package it would have installed.
  executable(node, `#!/bin/sh
echo "$*" >> "${join(root, "npm.log")}"
env | sort > "${join(root, "npm.env")}"
[ -e "${join(root, "npm-fails")}" ] && exit 1
prefix="" spec="" user="" global=""
while [ $# -gt 0 ]; do case "$1" in --prefix) prefix=$2; shift ;; --userconfig=*) user=\${1#--userconfig=} ;; --globalconfig=*) global=\${1#--globalconfig=} ;; ${PACKAGE}@*) spec=\${1#${PACKAGE}@} ;; esac; shift; done
cat "$global" > "${join(root, "npm.globalconfig")}" 2>/dev/null || true
# npm 11 stops before it installs when one file is both the user and the global config.
[ -n "$user" ] && [ "$user" = "$global" ] && { echo "npm: $user is both the user and the global config" >&2; exit 1; }
mkdir -p "$prefix/lib/node_modules/${PACKAGE}/node_modules/a"
printf '{"name":"${PACKAGE}","version":"%s"}\\n' "$spec" > "$prefix/lib/node_modules/${PACKAGE}/package.json"
: > "$prefix/lib/node_modules/${PACKAGE}/cli.js"
`);
  writeFileSync(join(root, "active"), `${running}\n`);
  writeFileSync(join(state, "status", "runner"), `layout=service\ndir=${prefix}\nheld=no\nrelease=yes\nunit=seira\n`);
  writeFileSync(join(state, "status", "last"), "run=0\nstate=done\nresult=updated\nat=0\nran=0\n");

  const request = join(state, "request", "request");
  const policy = join(root, "policy.json");
  const env = (extra: Record<string, string>) => ({
    PATH: `${fakes}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root, SEIRA_SERVICE_UNIT: "seira", SEIRA_UPDATE_STATE_DIR: state,
    SEIRA_UPDATE_POLICY: policy, SEIRA_UPDATE_BACKUP_DIR: backups, SEIRA_STABLE_URL: `file://${join(root, "stable.json")}`,
    SEIRA_NPM_REGISTRY: `file://${registry}`, SEIRA_SBIN_DIR: join(root, "sbin"), SEIRA_SYSTEMD_DIR: join(root, "systemd"),
    SEIRA_UPDATE_POLL_S: "0", SEIRA_UPDATE_WAIT_S: "2", SEIRA_UPDATE_ENGINE_WAIT_S: "0", SEIRA_RUNNER_QUIET_S: "0",
    SEIRA_RUNNER_IDLE_S: "0", SEIRA_RUNNER_GAP_S: "0", ...extra,
  });
  const run = (args: string[] = [], extra: Record<string, string> = {}) => spawnSync("bash", [RUNNER, ...args], { encoding: "utf8", input: "", timeout: 60_000, env: env(extra) });
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  return {
    root, prefix, pkg, data, state, backups, request, policy, run, setLatest,
    npmGlobalConfig: () => read(join(root, "npm.globalconfig")),
    /** The runner while another run holds its lock. */
    runHoldingLock: () => spawnSync("bash", ["-c", 'exec 9>"$1"; flock -n 9 || exit 3; bash "$2" 9>&-', "_", join(state, "lock"), RUNNER], {
      encoding: "utf8", input: "", timeout: 60_000, env: env({}),
    }),
    ask: (extra: Record<string, string> = {}, text = "x\n") => {
      writeFileSync(request, text);
      return run([], extra);
    },
    installed: () => JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version as string,
    previous: () => JSON.parse(readFileSync(join(prefix, "lib", "node_modules", "@seira-bot", ".seira-previous", "package.json"), "utf8")).version as string,
    active: () => read(join(root, "active")).trim(),
    last: () => parseRun(readFileSync(join(state, "status", "last"), "utf8")),
    lastText: () => readFileSync(join(state, "status", "last"), "utf8"),
    runner: () => parseRunner(readFileSync(join(state, "status", "runner"), "utf8")),
    copies: () => (existsSync(backups) ? readdirSync(backups).sort() : []),
    calls: () => read(log).trim().split("\n").filter(Boolean),
    npm: () => read(join(root, "npm.log")).trim().split("\n").filter(Boolean),
    npmEnv: () => read(join(root, "npm.env")),
    blocked: () => read(join(state, "blocked")),
    copyPath: (name: string) => join(backups, name),
    tarList: (name: string) => spawnSync("tar", ["-tzf", join(backups, name)], { encoding: "utf8" }).stdout.trim().split("\n").sort(),
    stickVersion: (version: string) => writeFileSync(join(root, `stuck-${version}`), ""),
    changeRecordAt: (version: string, text: string) => writeFileSync(join(root, `record-${version}`), text),
    breakVersion: (version: string) => writeFileSync(join(root, `broken-${version}`), ""),
    file: (name: string) => join(root, name),
  };
}

describe.skipIf(process.platform !== "linux")("deploy/service-update-runner.sh", { timeout: hostTimeout(60_000) }, () => {
  it("parses as bash", () => {
    expect(spawnSync("bash", ["-n", RUNNER]).status).toBe(0);
  });

  it("does nothing without a request, and says again what it updates", () => {
    const box = host();
    const out = box.run();
    expect(out.status).toBe(0);
    expect(box.npm()).toEqual([]);
    expect(box.calls().filter((call) => /systemctl (stop|start)/.test(call))).toEqual([]);
    expect(box.runner()).toEqual({ layout: "service", dir: box.prefix, held: false, release: true, ops: true, probe: true, clone: true, unit: "seira" });
    expect(box.last()).toMatchObject({ run: 0, result: "updated" });
  });

  it("takes a request: npm's newest version as the service user, a root-only copy of the data first, then a healthy start", () => {
    const box = host();
    for (const name of ["cache", ".cache"]) {
      mkdirSync(join(box.data, name));
      writeFileSync(join(box.data, name, "generated"), "cache");
    }
    // The runner never reads the request: none of this can choose a version, a flag or a path.
    const out = box.ask({}, `--rollback\n--version 0.1.210\n${PACKAGE}@0.1.210\n--registry=https://evil.example\n$(touch ${box.file("pwned")})\n`);
    expect(out.status, out.stderr).toBe(0);
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(box.file("pwned"))).toBe(false);
    expect(box.installed()).toBe(NEW);
    expect(box.active()).toBe(NEW);
    expect(box.previous()).toBe(OLD);
    expect(box.last()).toMatchObject({ run: 1, state: "done", result: "updated", version: NEW });

    const [npm] = box.npm();
    expect(npm).toContain(`install --global --prefix ${box.prefix}/.seira-update/prefix --ignore-scripts`);
    expect(npm).toContain(`--userconfig=/dev/null --globalconfig=${box.root}/state/npmrc`);
    expect(npm).toContain(`--registry=file://${box.root}/registry/ ${PACKAGE}@${NEW}`);
    // npm sees none of root's environment, and no home of the service user's.
    expect(box.npmEnv()).not.toMatch(/^SEIRA_/m);
    expect(box.npmEnv()).not.toContain(`HOME=${box.root}/home\n`);
    expect(box.npmEnv()).toContain(`HOME=${box.prefix}/.seira-update/home`);
    expect(box.calls()).toContain("runuser seira");
    expect(existsSync(join(box.prefix, ".seira-update"))).toBe(false);

    const copies = box.copies();
    expect(copies).toHaveLength(1);
    const copyName = `seira-data-${OLD}-`;
    expect(copies[0]!.startsWith(copyName)).toBe(true);
    expect(copies[0]!.slice(copyName.length)).toMatch(/^\d{8}T\d{6}Z\.tar\.gz$/);
    expect(box.tarList(copies[0]!)).toEqual(["./", "./config.json"]);
    expect(readFileSync(join(box.data, "cache", "generated"), "utf8")).toBe("cache");
    expect(box.calls().findIndex((call) => call === "systemctl stop seira.service")).toBeLessThan(box.calls().findIndex((call) => call === "systemctl start seira.service"));
    expect(existsSync(join(box.state, "journal"))).toBe(false);
  });

  it("copies only a valid operation id of the request into its reports, and nothing else of it", () => {
    const box = host();
    expect(box.ask({}, "0f8fad5b-d9cb-469f-a165-70867728950e\n--rollback\n").status).toBe(0);
    expect(box.last()).toMatchObject({ state: "done", op: "0f8fad5b-d9cb-469f-a165-70867728950e" });
    expect(box.lastText()).not.toContain("rollback");
    const other = host();
    expect(other.ask({}, "$(touch pwned)-xxxxxxxx\n").status).toBe(0);
    expect(other.last()).not.toHaveProperty("op");
    expect(other.lastText()).not.toContain("touch");
  });

  it("writes a receipt for each operation id before it runs, and ignores a reused id with a rejected receipt", () => {
    const box = host();
    const receipt = () => readFileSync(join(box.state, "status", "receipt"), "utf8");
    expect(box.ask({}, "req-0001-aaaa\n").status).toBe(0);
    expect(receipt()).toMatch(/^op=req-0001-aaaa\nstate=accepted\nat=\d+\n$/);
    expect(box.last()).toMatchObject({ op: "req-0001-aaaa", state: "done" });
    const npm = box.npm().length;
    const lastRun = box.last()?.run;
    expect(box.ask({}, "req-0001-aaaa\n").status).toBe(0);
    expect(receipt()).toMatch(/^op=req-0001-aaaa\nstate=rejected\nreason=reused\nat=\d+\n$/);
    expect(box.npm().length).toBe(npm);
    expect(box.last()?.run).toBe(lastRun);
    expect(box.ask({}, "req-0002-bbbb\n").status).toBe(0);
    expect(receipt()).toMatch(/^op=req-0002-bbbb\nstate=accepted\n/);
  });

  it("claims the request with one rename and keeps it under its id, and does nothing when the server took it back first", () => {
    const box = host();
    expect(box.ask({}, "req-0001-aaaa\n").status).toBe(0);
    expect(existsSync(box.request)).toBe(false);
    expect(readFileSync(join(box.state, "claimed", "req-0001-aaaa"), "utf8")).toBe("req-0001-aaaa\n");
    const lost = host();
    expect(lost.run().status).toBe(0);
    expect(lost.npm()).toEqual([]);
    expect(existsSync(join(lost.state, "claimed"))).toBe(false);
    expect(existsSync(join(lost.state, "status", "receipt"))).toBe(false);
  });

  it("does not run, and leaves the request claimed with no receipt, when the receipt can't be written", () => {
    const box = host();
    mkdirSync(join(box.state, "status", "receipt"));
    writeFileSync(join(box.state, "status", "receipt", "keep"), "x");
    const before = box.lastText();
    expect(box.ask({}, "req-0001-aaaa\n").status).not.toBe(0);
    expect(box.npm()).toEqual([]);
    expect(box.lastText()).toBe(before);
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(join(box.state, "claimed", "req-0001-aaaa"))).toBe(true);
  });

  it("answers a probe with an idle receipt that names the last operation, and runs no update", () => {
    const box = host();
    expect(box.ask({}, "probe-0001-aaaa\nprobe\n").status).toBe(0);
    expect(readFileSync(join(box.state, "status", "receipt"), "utf8")).toMatch(/^op=probe-0001-aaaa\nstate=idle\nkind=probe\nlast=\noutcome=updated\nat=\d+\n$/);
    expect(box.npm()).toEqual([]);
    expect(box.last()).toMatchObject({ run: 0 });
  });

  it("writes no receipt and runs nothing for a probe with no id or an invalid id, and keeps the receipt that is there", () => {
    const box = host();
    const receipt = join(box.state, "status", "receipt");
    const old = "op=old-0001-aaaa\nstate=rejected\nreason=reused\nat=1\n";
    writeFileSync(receipt, old);
    for (const bad of ["\nprobe\n", "bad id!\nprobe\n", "short\nprobe\n"]) {
      box.ask({}, bad);
      expect(readFileSync(receipt, "utf8"), JSON.stringify(bad)).toBe(old);
      expect(box.npm()).toEqual([]);
    }
  });

  it("gives no idle answer to a probe while another run holds the lock, whatever the last report says, and answers idle for a run that died", () => {
    const dead = host();
    writeFileSync(join(dead.state, "status", "last"), "run=1\nstate=running\nat=1\nran=1\n");
    expect(dead.ask({}, "probe-0001-aaaa\nprobe\n").status).toBe(0);
    expect(readFileSync(join(dead.state, "status", "receipt"), "utf8")).toMatch(/^op=probe-0001-aaaa\nstate=idle\nkind=probe\n/);
    const locked = host();
    writeFileSync(join(locked.state, "status", "last"), "run=1\nstate=running\nat=1\nran=1\n");
    writeFileSync(locked.request, "probe-0001-aaaa\nprobe\n");
    locked.runHoldingLock();
    expect(existsSync(join(locked.state, "status", "receipt"))).toBe(false);
    expect(locked.npm()).toEqual([]);
  });

  it.each([false, true])("lets an admin close a run that the runner left running, with an activity row first (asked from the app: %s)", async (asked) => {
    await verifyCloseOfCutOffRun(() => {
      const box = host();
      const node = join(box.root, "tools", "bin", "node");
      return {
        dir: box.state, request: box.request, install: "npm", run: () => void box.run(),
        crash: () => {
          const text = readFileSync(node, "utf8");
          const firstLine = text.indexOf("\n") + 1;
          writeFileSync(node, text.slice(0, firstLine) + killRunnerSnippet("service-update-runner.sh", box.state) + text.slice(firstLine));
        },
      };
    }, asked);
  }, hostTimeout(180_000));

  it("does not follow a link as the request: no id in the reports, and its target is not created", () => {
    const box = host();
    const target = box.file("root-would-create-this");
    symlinkSync(target, box.request);
    expect(box.run().status).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(box.last()).not.toHaveProperty("op");
  });

  it("says up to date, without stopping the server, when npm has nothing newer", () => {
    const box = host({ latest: OLD });
    expect(box.ask().status).toBe(0);
    expect(box.npm()).toEqual([]);
    expect(box.calls().filter((call) => /systemctl (stop|start)/.test(call))).toEqual([]);
    expect(box.last()).toMatchObject({ result: "updated", version: OLD });
  });

  it("follows the stable channel when it names a version npm has, and waits when npm does not have it yet", () => {
    const pinned = host({ stable: OLD, latest: NEW });
    expect(pinned.ask().status).toBe(0);
    expect(pinned.installed()).toBe(OLD);
    expect(pinned.npm()).toEqual([]);

    const waiting = host({ stable: "0.1.252", latest: "0.1.252" });
    expect(waiting.ask().status).toBe(0);
    expect(waiting.npm()).toEqual([]);
    expect(waiting.last()).toMatchObject({ result: "updated", version: OLD });
  });

  it("puts the old version and its data back when the new one does not answer, and does not try that version again", () => {
    const box = host();
    box.breakVersion(NEW);
    const out = box.ask();
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`${NEW} is not healthy`);
    expect(box.installed()).toBe(OLD);
    expect(box.active()).toBe(OLD);
    expect(box.last()).toMatchObject({ result: "rolled-back", version: NEW });
    // What the newer version wrote is gone; what the copy leaves out was never touched.
    expect(existsSync(join(box.data, `seen-${NEW}`))).toBe(false);
    expect(readFileSync(join(box.data, "config.json"), "utf8")).toBe('{"profile":"before"}\n');
    expect(readFileSync(join(box.data, "workspaces", "big"), "utf8")).toBe("kept out of the copy\n");
    expect(existsSync(join(box.data, ".seira-update-replaced"))).toBe(false);
    expect(box.blocked()).toBe(`installed=${OLD}\ntarget=${NEW}\n`);

    expect(box.ask().status).toBe(0);
    expect(box.last()).toMatchObject({ run: 2, result: "not-retried" });
    expect(box.npm()).toHaveLength(1);
  });

  it("counts an old version as healthy after a rollback when it answers under its old name and does not say its version", () => {
    const box = host({ oldNames: true });
    box.breakVersion(NEW);
    const out = box.ask();
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`${NEW} is not healthy`);
    expect(box.installed()).toBe(OLD);
    expect(box.active()).toBe(OLD);
    expect(box.last()).toMatchObject({ result: "rolled-back", version: NEW });
    expect(box.last().result).not.toBe("rollback-failed");
  });

  it("takes back a new version that does not give the name Seira", () => {
    const box = host({ oldNames: true });
    const out = box.ask({ SEIRA_UPDATE_WAIT_S: "2" });
    expect(out.stdout).toContain(`${NEW} is not healthy`);
    expect(box.installed()).toBe(OLD);
    expect(box.last()).toMatchObject({ result: "rolled-back", version: NEW });
  });

  it("lets a version that has begun to answer finish its three answers after the time to wait is up", () => {
    const box = host();
    const out = box.ask({ SEIRA_UPDATE_WAIT_S: "0" });
    expect(out.status, out.stderr).toBe(0);
    expect(box.active()).toBe(NEW);
    expect(box.last()).toMatchObject({ result: "updated", version: NEW });
  });

  it("clears the request with the rights of the request folder's owner, and runs a request once", () => {
    const box = host();
    const owner = userInfo().username;
    mkdirSync(join(box.state, "request", "fresh"), { recursive: true });
    writeFileSync(join(box.state, "request", "fresh", "inner"), "x\n");
    const out = box.ask();
    expect(out.status, out.stderr).toBe(0);
    expect(existsSync(box.request)).toBe(false);
    expect(existsSync(join(box.state, "request", "fresh"))).toBe(false);
    const calls = box.calls();
    const clearing = calls.indexOf(`runuser ${owner}`);
    expect(clearing).toBeGreaterThanOrEqual(0);
    expect(clearing).toBeLessThan(calls.indexOf("runuser seira"));
    expect(box.run().status).toBe(0);
    expect(box.npm()).toHaveLength(1);
    expect(box.last()).toMatchObject({ run: 1, result: "updated" });
  });

  it("keeps everything when the server does not stop during a rollback", () => {
    const box = host();
    box.breakVersion(NEW);
    box.stickVersion(NEW);
    const out = box.ask();
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("nothing was put back");
    expect(box.last()).toMatchObject({ result: "rollback-failed", version: NEW });
    expect(box.installed()).toBe(NEW);
    expect(box.previous()).toBe(OLD);
    expect(existsSync(join(box.data, `seen-${NEW}`))).toBe(true);
    expect(existsSync(join(box.data, ".seira-update-replaced"))).toBe(false);
    expect(readFileSync(join(box.state, "journal"), "utf8")).toContain("step=rolling-back");
    expect(box.copies()).toHaveLength(1);
  });

  it("changes nothing when npm cannot install the version, and does not count it against the gap", () => {
    const box = host();
    writeFileSync(box.file("npm-fails"), "");
    expect(box.ask({ SEIRA_RUNNER_GAP_S: "3600" }).status).toBe(0);
    expect(box.last()).toMatchObject({ result: "refused" });
    expect(box.lastText()).toContain("\nran=0\n");
    expect(box.installed()).toBe(OLD);
    expect(box.calls().filter((call) => /systemctl (stop|start)/.test(call))).toEqual([]);
    expect(box.copies()).toEqual([]);
  });

  it("gives npm a fresh empty global config, and refuses a link in its place", () => {
    const evil = "registry=https://evil.example/\nignore-scripts=false\n";
    const old = host();
    writeFileSync(join(old.state, "npmrc"), evil);
    expect(old.ask().status).toBe(0);
    expect(old.installed()).toBe(NEW);
    expect(old.npmGlobalConfig()).toBe("");
    expect(readFileSync(join(old.state, "npmrc"), "utf8")).toBe("");

    const linked = host();
    writeFileSync(linked.file("evil-npmrc"), evil);
    symlinkSync(linked.file("evil-npmrc"), join(linked.state, "npmrc"));
    const result = linked.ask();
    expect(result.status).not.toBe(0);
    expect(`${result.stderr}${result.stdout}`).toContain("is a link");
    expect(linked.npm()).toEqual([]);
    expect(linked.installed()).toBe(OLD);
    expect(readFileSync(linked.file("evil-npmrc"), "utf8")).toBe(evil);
  });

  it("refuses a request held by the owner's policy, one too soon after a run, and one that is busy", () => {
    const held = host();
    writeFileSync(held.policy, '{ "updates": "hold" }\n');
    expect(held.ask().status).toBe(0);
    expect(held.last()).toMatchObject({ result: "held" });
    expect(held.runner()).toMatchObject({ held: true });
    expect(held.npm()).toEqual([]);

    const soon = host();
    writeFileSync(join(soon.state, "status", "last"), `run=4\nstate=done\nresult=updated\nat=0\nran=${Math.floor(Date.now() / 1000)}\n`);
    expect(soon.ask({ SEIRA_RUNNER_GAP_S: "3600" }).status).toBe(0);
    expect(soon.last()).toMatchObject({ run: 5, result: "too-soon" });
    expect(soon.npm()).toEqual([]);

    const busy = host();
    writeFileSync(busy.request, "x\n");
    expect(busy.runHoldingLock().status).toBe(0);
    expect(busy.last()).toMatchObject({ result: "busy" });
    expect(busy.npm()).toEqual([]);
  });

  it("refuses to run npm when the service user can change node or npm", () => {
    const box = host({ ownsNode: true });
    expect(box.ask().status).toBe(0);
    const last = box.last();
    expect(last).toMatchObject({ result: "unsafe" });
    expect(last?.detail).toMatch(new RegExp(`^${box.root}/tools/bin/node \\S+:\\S+ \\d+$`));
    expect(box.npm()).toEqual([]);
  });

  it("has nothing to update for a service that runs as root", () => {
    const box = host({ user: "root" });
    expect(box.ask().status).toBe(0);
    expect(box.last()).toMatchObject({ result: "no-updater" });
    expect(box.npm()).toEqual([]);
  });

  it("keeps a run cut off after a healthy start, and stops for a person at any other", () => {
    const kept = host();
    writeFileSync(join(kept.pkg, "package.json"), JSON.stringify({ name: PACKAGE, version: NEW }));
    writeFileSync(kept.file("active"), `${NEW}\n`);
    writeFileSync(join(kept.state, "journal"), `step=started\nfrom=${OLD}\nto=${NEW}\ncopy=x\nby=runner\n`);
    expect(kept.ask({}).status).toBe(0);
    expect(kept.last()).toMatchObject({ result: "updated" });
    expect(existsSync(join(kept.state, "journal"))).toBe(false);

    const stuck = host();
    writeFileSync(join(stuck.state, "journal"), `step=swapping\nfrom=${OLD}\nto=${NEW}\ncopy=x\nby=runner\n`);
    expect(stuck.ask().status).toBe(0);
    expect(stuck.last()).toMatchObject({ result: "failed" });
    expect(stuck.npm()).toEqual([]);
  });

  it("updates for a person with --now, and --rollback --yes puts that version and its data back", () => {
    const box = host();
    writeFileSync(join(box.data, "cache"), "regular file");
    symlinkSync("workspaces", join(box.data, ".cache"));
    const now = box.run(["--now"]);
    expect(now.status, now.stderr).toBe(0);
    expect(box.installed()).toBe(NEW);
    expect(box.copies()[0]).toMatch(/-manual\.tar\.gz$/);
    writeFileSync(join(box.data, "config.json"), '{"profile":"after"}\n');

    const refused = box.run(["--rollback"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("--yes");
    expect(box.installed()).toBe(NEW);

    const back = box.run(["--rollback", "--yes"]);
    expect(back.status, back.stderr).toBe(0);
    expect(box.installed()).toBe(OLD);
    expect(box.active()).toBe(OLD);
    expect(readFileSync(join(box.data, "config.json"), "utf8")).toBe('{"profile":"before"}\n');
    expect(readFileSync(join(box.data, "cache"), "utf8")).toBe("regular file");
    expect(readFileSync(join(box.data, ".cache", "big"), "utf8")).toBe("kept out of the copy\n");
    expect(box.blocked()).toBe(`installed=${OLD}\ntarget=${NEW}\n`);
  });

  it("never copies the owner hand-off's key and choices, and a rollback leaves the ones that are there", () => {
    const box = host(), key = join(box.data, "owner-handoff-key.json"), choice = join(box.data, "owner-handoff.json");
    writeFileSync(key, "old key");
    expect(box.run(["--now"]).status).toBe(0);
    const copy = box.copies()[0]!;
    expect(box.tarList(copy)).not.toContain("./owner-handoff-key.json");
    // A copy from an earlier runner can hold them.
    writeFileSync(choice, "on");
    const copyFile = box.copyPath(copy), unpacked = `${copyFile}.tar`;
    writeFileSync(unpacked, gunzipSync(readFileSync(copyFile)));
    const added = spawnSync("tar", ["-C", box.data, "-rf", unpacked, "./owner-handoff-key.json", "./owner-handoff.json"], { encoding: "utf8" });
    writeFileSync(copyFile, gzipSync(readFileSync(unpacked)));
    expect(added.status, added.stderr).toBe(0);
    expect(box.tarList(copy)).toContain("./owner-handoff-key.json");
    writeFileSync(key, "new key");
    writeFileSync(choice, "off");
    expect(box.run(["--rollback", "--yes"]).status).toBe(0);
    expect([readFileSync(key, "utf8"), readFileSync(choice, "utf8")]).toEqual(["new key", "off"]);
  });

  it("goes back only with the clone record as it is now", () => {
    for (const [before, after] of [["frozen", "frozen"], ["staged", "revoked"], [null, "frozen"], ["frozen", ""]] as const) {
      const box = host();
      const record = join(box.data, "clone-move.json");
      if (before) writeFileSync(record, before);
      expect(box.run(["--now"]).status).toBe(0);
      writeFileSync(record, after);
      const back = box.run(["--rollback", "--yes"]);
      const same = before === after;
      expect(back.status, back.stdout).toBe(same ? 0 : 2);
      expect([box.installed(), box.active()]).toEqual(same ? [OLD, OLD] : [NEW, NEW]);
      expect(readFileSync(record, "utf8")).toBe(after);
      expect(existsSync(join(box.state, "journal"))).toBe(false);
      if (!same) expect(back.stdout).toContain("would let both servers work");
    }
  });

  it("refuses a clone record that is a link", () => {
    const box = host();
    const record = join(box.data, "clone-move.json");
    writeFileSync(record, "frozen");
    expect(box.run(["--now"]).status).toBe(0);
    rmSync(record);
    writeFileSync(join(box.data, "elsewhere"), "frozen");
    symlinkSync("elsewhere", record);
    expect(box.run(["--rollback", "--yes"]).status).toBe(2);
    rmSync(record);
    symlinkSync("nowhere", record);
    expect(box.run(["--rollback", "--yes"]).status).toBe(2);
    expect(box.installed()).toBe(NEW);
  });

  it("takes no record from the copy for a held folder that lost its own", () => {
    for (const [format, status] of [[HELD_FORMAT, 2], [1, 0]] as const) {
      const box = host();
      const record = join(box.data, "clone-move.json");
      writeFileSync(record, "committed");
      expect(box.run(["--now"]).status).toBe(0);
      rmSync(record);
      writeFileSync(join(box.data, "data-format.json"), JSON.stringify({ format }));
      expect(box.run(["--rollback", "--yes"]).status).toBe(status);
    }
  });

  it("keeps the record in place when the copy can't be put back whole", () => {
    const box = host();
    const record = join(box.data, "clone-move.json");
    writeFileSync(record, "frozen");
    expect(box.run(["--now"]).status).toBe(0);
    executable(join(box.root, "fakes", "runuser"), '#!/bin/sh\nshift 2\n[ "$1" = -- ] && shift\ncase "$*" in *" -xf -") cat >/dev/null; exit 2 ;; esac\nexec "$@"\n');
    expect(box.run(["--rollback", "--yes"]).status).toBe(2);
    expect(readFileSync(record, "utf8")).toBe("frozen");
  });

  it("can still update after a rollback that the clone record stopped", () => {
    const box = host();
    expect(box.run(["--now"]).status).toBe(0);
    box.stickVersion(NEW);
    expect(box.run(["--rollback", "--yes"]).status).toBe(2);
    rmSync(box.file(`stuck-${NEW}`));
    writeFileSync(join(box.data, "clone-move.json"), "frozen");
    expect(box.run(["--rollback", "--yes"]).stdout).toContain("--now");
    expect(existsSync(join(box.state, "journal"))).toBe(false);
    expect(box.run(["--now"]).status).toBe(0);
  });

  it("keeps the new version when it fails after the clone record changed, and settles once it answers", () => {
    const box = host();
    writeFileSync(join(box.data, "clone-move.json"), "staged");
    box.breakVersion(NEW);
    box.changeRecordAt(NEW, "revoked");
    box.ask();
    expect(box.last()).toMatchObject({ result: "rollback-failed" });
    expect([box.installed(), box.active()]).toEqual([NEW, NEW]);
    expect(readFileSync(join(box.data, "clone-move.json"), "utf8")).toBe("revoked");
    rmSync(box.file(`broken-${NEW}`));
    expect(box.run(["--now"]).status).toBe(0);
    expect(existsSync(join(box.state, "journal"))).toBe(false);
  });

  it("installs the units, root's copy and the request folder, and refuses a host whose button updates Docker", () => {
    const box = host();
    rmSync(box.state, { recursive: true });
    writeFileSync(box.file("protect"), "strict\n");
    const out = box.run(["--install"]);
    expect(out.status, out.stderr).toBe(0);
    expect(readFileSync(join(box.root, "sbin", "seira-service-update"), "utf8")).toBe(readFileSync(RUNNER, "utf8"));
    const path = readFileSync(join(box.root, "systemd", "seira-update.path"), "utf8");
    expect(path).toContain(`PathExists=${box.state}/request/request`);
    expect(path).toContain(`PathChanged=${box.policy}`);
    const service = readFileSync(join(box.root, "systemd", "seira-update.service"), "utf8");
    expect(service).toContain(`ExecStart=${box.root}/sbin/seira-service-update`);
    expect(service).toContain(`SEIRA_SERVICE_UNIT=seira SEIRA_STABLE_URL=file://${box.root}/stable.json SEIRA_NPM_REGISTRY=file://${box.root}/registry`);
    expect(box.calls()).toContain("systemctl enable --now seira-update.path");
    expect(box.calls().some((call) => call.startsWith(`install -d -m 0700 -o ${process.getuid!() + 1} -g ${process.getgid!() + 1} ${box.state}/request`))).toBe(true);
    expect(box.runner()).toEqual({ layout: "service", dir: box.prefix, held: false, release: true, ops: true, probe: true, clone: true, unit: "seira" });
    expect(out.stdout).toContain(`ReadWritePaths=${box.state}/request`);

    const docker = host();
    writeFileSync(join(docker.state, "status", "runner"), "layout=compose\ndir=/opt/seira\nheld=no\n");
    const refused = docker.run(["--install"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Docker");
    expect(existsSync(join(docker.root, "systemd", "seira-update.path"))).toBe(false);
  });
});
