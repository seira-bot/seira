import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dockerRunnerSetup } from "../../server/server-update.ts";
import { LEGACY_SERVICE } from "./legacy-names.mjs";

const SCRIPT = join(import.meta.dirname, "..", "..", "deploy", "update.sh");
const RUNNER = join(import.meta.dirname, "..", "..", "deploy", "update-runner.sh");
const FAKE = join(import.meta.dirname, "fake-compose-docker.mjs");
const REPO = "ghcr.io/seira-bot/seira";
const posix = process.platform !== "win32";

const id = (letter: string) => `sha256:${letter.repeat(64)}`;
const OLD = { id: id("a"), refs: [`${REPO}:latest`, `${REPO}@${id("1")}`], version: "0.1.250", local: true, engine: true };
const NEW = { id: id("b"), refs: [`${REPO}@${id("2")}`, `${REPO}:v0.1.251`], version: "0.1.251", local: false, engine: true };
const ENV = "DOMAIN=seira.example.test\nSEIRA_SIGNIN_EMAILS=owner@example.test\n";
/** .env after a rollback: as it was, with the version that ran before pinned by its digest, so a tag that moved since
 * (the installer's `stable`) cannot bring the undone version back on a later run of the installer. */
const ROLLED_BACK = `${ENV}SEIRA_IMAGE=${OLD.refs[1]}\n`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Every file under `dir` with its content: what "the data as it was" means. */
function tree(dir: string, prefix = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) Object.assign(files, tree(path, `${prefix}${name}/`));
    else files[`${prefix}${name}`] = readFileSync(path, "utf8");
  }
  return files;
}

/** A stable.json as promote-stable.yml writes it: the newest entry first, then every version stable before it. */
function stableRecord(version: string, image: string, earlier: string[] = []) {
  const history = [version, ...earlier].map((entry, at) => ({ version: entry, promotedAt: `2026-11-${String(10 - at).padStart(2, "0")}T00:00:00.000Z` }));
  return JSON.stringify({ channel: "stable", version, image, cloudHomeImage: `${REPO}-cloud-home@${id("9")}`, platforms: ["linux/amd64", "linux/arm64"], promotedAt: history[0]!.promotedAt, history }, null, 2);
}

/** A Compose install on version 0.1.250 with some data, and a stable channel that names `target`. */
function install(target: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "seira-update-"));
  dirs.push(root);
  const deploy = join(root, "deploy");
  const fake = join(root, "fake");
  const data = join(fake, "volumes", "deploy_data");
  mkdirSync(join(root, "bin"));
  mkdirSync(deploy);
  mkdirSync(join(data, ".seira"), { recursive: true });
  writeFileSync(join(data, ".seira", "bots.json"), '[{"name":"Mira"}]');
  writeFileSync(join(data, "started-by.txt"), "0.1.250\n");
  copyFileSync(SCRIPT, join(deploy, "update.sh"));
  copyFileSync(RUNNER, join(deploy, "update-runner.sh"));
  // The repository at the new version's tag, where an update in the installer's folder takes both scripts from.
  const source = join(root, "source");
  mkdirSync(join(source, "deploy"), { recursive: true });
  copyFileSync(SCRIPT, join(source, "deploy", "update.sh"));
  copyFileSync(RUNNER, join(source, "deploy", "update-runner.sh"));
  const runnerState = join(root, "runner-state");
  writeFileSync(join(deploy, "docker-compose.yml"), "services: {}\n");
  writeFileSync(join(deploy, ".env"), ENV);
  writeFileSync(join(root, "bin", "docker"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(join(root, "bin", "docker"), 0o755);
  const next = { ...NEW, ...target };
  // A version that never answers is waited for; two seconds of that is enough here.
  const wait = next.behaviour === "silent" ? { SEIRA_UPDATE_WAIT_S: "2" } : {};
  writeFileSync(join(fake, "state.json"), JSON.stringify({
    serial: 1, composeReadsPin: true, defaultImage: `${REPO}:latest`, dataVolume: "deploy_data", images: [OLD, next],
    containers: { seira: { id: "seira-1", image: OLD.id, status: "running", restarts: 0 }, caddy: { id: "caddy-1", status: "running" } },
    ...extra,
  }));
  writeFileSync(join(root, "stable.json"), stableRecord(next.version, next.refs[0]!));
  const state = () => JSON.parse(readFileSync(join(fake, "state.json"), "utf8"));
  const run = (args: string[] = [], options: { input?: string; env?: Record<string, string>; unset?: string[]; umask?: string } = {}) => {
    const script = [join(deploy, "update.sh"), ...args];
    const command = options.umask ? ["-c", `umask ${options.umask}; exec bash "$0" "$@"`, ...script] : script;
    const env: Record<string, string> = {
      // sbin: sha256sum is /sbin/sha256sum on macOS.
      PATH: `${join(root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root, FAKE_DOCKER_DIR: fake,
      SEIRA_STABLE_URL: `file://${join(root, "stable.json")}`, SEIRA_NEWEST_URL: `file://${join(root, "newest.json")}`,
      SEIRA_UPDATE_SOURCE: `file://${source}`, SEIRA_UPDATE_STATE_DIR: runnerState, SEIRA_SBIN_DIR: join(root, "sbin"),
      SEIRA_UPDATE_POLL_S: "0", SEIRA_UPDATE_WAIT_S: "120", SEIRA_UPDATE_ENGINE_WAIT_S: "1", ...wait, ...options.env,
    };
    for (const name of options.unset ?? []) delete env[name];
    const result = spawnSync("bash", command, { encoding: "utf8", input: options.input ?? "", timeout: 60_000, env });
    return { ...result, said: result.stdout.trim().split("\n") };
  };
  const calls = () => (existsSync(join(fake, "calls.log")) ? readFileSync(join(fake, "calls.log"), "utf8").trim().split("\n") : []);
  /** The copies of the data an update made, oldest first: one Docker volume each. */
  const copies = () => readdirSync(join(fake, "volumes")).filter((name) => name.startsWith("deploy_data-before-update-")).sort();
  return {
    root, deploy, fake, data, state, run, calls, copies, source, runnerState,
    setState: (patch: Record<string, unknown>) => writeFileSync(join(fake, "state.json"), JSON.stringify({ ...state(), ...patch })),
    env: () => readFileSync(join(deploy, ".env"), "utf8"),
    backup: () => {
      const [only, ...more] = copies();
      if (!only || more.length) throw new Error(`expected one copy of the data, found: ${copies().join(", ")}`);
      return join(fake, "volumes", only);
    },
    journal: () => existsSync(join(deploy, ".update", "journal")),
    last: () => existsSync(join(deploy, ".update", "last")),
  };
}

describe.skipIf(!posix)("deploy/update.sh", () => {
  it("is valid bash", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
  });

  it("copies the data aside, pins the stable image by digest, and waits until the new version answers and can start bots", () => {
    const box = install();
    const before = tree(box.data);
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toEqual([
      "Downloading 0.1.251…",
      "Stopping the server and copying its data aside…",
      "Starting 0.1.251…",
      "Waiting for it to answer and to be able to start bots…",
      "Updated from 0.1.250 to 0.1.251.",
      `The data from before the update is kept in the Docker volume ${box.copies()[0]} until the next update.`,
      "To go back to it: ./update.sh --rollback",
    ]);
    expect(box.copies()).toEqual([expect.stringMatching(/^deploy_data-before-update-\d{8}T\d{6}Z$/)]);
    expect(box.env()).toBe(`${ENV}SEIRA_IMAGE=${NEW.refs[0]}\n`);
    expect(box.state().containers.seira).toMatchObject({ image: NEW.id, status: "running" });
    expect(tree(box.backup())).toEqual(before);
    expect(tree(box.data)["started-by.txt"]).toBe("0.1.250\n0.1.251\n");
    expect(box.journal()).toBe(false);
    const calls = box.calls();
    const order = [
      calls.findIndex((call) => call.startsWith("pull")), calls.indexOf("compose stop"), calls.findIndex((call) => call.includes("tar --no-recursion")),
      calls.findIndex((call) => call.includes("same /from /to")), calls.findIndex((call) => call.startsWith("compose up")),
      calls.findLastIndex((call) => call.includes("/api/health")),
    ];
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(calls.find((call) => call.includes("tar --no-recursion"))).toContain(
      `run --rm --network none --user 0:0 --label com.seira.role=update-helper -v deploy_data:/from:ro -v ${box.copies()[0]}:/to --entrypoint bash ${OLD.id} -o pipefail`,
    );
    // The server was stopped, and seen to be stopped, before the copy.
    expect(calls.slice(calls.indexOf("compose stop"), calls.findIndex((call) => call.includes("tar --no-recursion"))).some((call) => call.includes("{{.State.Running}}"))).toBe(true);
  });

  it("skips generated directories only within the designated roots and restores an older complete copy", () => {
    const box = install();
    const task = ".seira/task-workspaces/bot/thread/a project";
    const work = ".seira/workspaces/bot";
    const put = (root: string, path: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), path);
    };
    const skipped = [
      ".cache/browser", ".npm/_cacache/index", ".seira/cache/node-compile", ".seira/.cache/data",
      ".seira/tools/npm-home/cache/entry", `${work}/node_modules/mod`, `${work}/.next/cache/pack`,
      ...["node_modules", ".cache", ".pnpm-store", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
        ".turbo", ".parcel-cache", ".next/cache", ".npm/_cacache"].map((name) => `${task}/${name}/item`),
      `${task}/.venv/pyvenv.cfg`, `${task}/venv/pyvenv.cfg`,
    ];
    const kept = [
      ".npmrc", ".seira/tools/npm/node_modules/engine/main", ".seira/tools/npm-home/.npmrc", ".seira/.backups/old/cache/item",
      ".seira/task-workspaces/.pruned/bot/node_modules/item", ".seira/task-workspaces/bot/.cache/file",
      ".seira/workspaces/node_modules/file", ".seira/attachments/node_modules/image", `${work}/venv/source`,
      `${work}/.venv/main.py`, `${work}/.next/output`, `${work}/nested/node_modules`, `${task}/.git/refs/heads/node_modules/topic`,
      `${task}/--draft\nname`, `${task}/.env`, `${task}/package-lock.json`, `${task}/src/edit.ts`, `${task}/cache/content`,
    ];
    for (const path of [...skipped, ...kept]) put(box.data, path);
    symlinkSync("../venv/source", join(box.data, work, ".venv/pyvenv.cfg"));
    symlinkSync("../.venv", join(box.data, work, "nested/.cache"));
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const backup = box.backup();
    for (const path of skipped) {
      expect(existsSync(dirname(join(backup, path))), path).toBe(false);
      expect(readFileSync(join(box.data, path), "utf8")).toBe(path);
    }
    for (const path of kept) expect(readFileSync(join(backup, path), "utf8")).toBe(path);
    expect(readlinkSync(join(backup, work, "nested/.cache"))).toBe("../.venv");
    const legacy = `${task}/node_modules/legacy`;
    put(backup, legacy);
    const back = box.run(["--rollback", "--yes"]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(readFileSync(join(box.data, legacy), "utf8")).toBe(legacy);
    for (const path of kept) expect(readFileSync(join(box.data, path), "utf8")).toBe(path);
  });

  it("never copies the owner hand-off's key and choices, and a rollback leaves the ones that are there", () => {
    const box = install(), at = (root: string, name: string) => join(root, ".seira", name);
    const key = "owner-handoff-key.json", choice = "owner-handoff.json";
    mkdirSync(join(box.data, ".seira"), { recursive: true });
    writeFileSync(at(box.data, key), "old key");
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(existsSync(at(box.backup(), key))).toBe(false);
    writeFileSync(at(box.data, key), "new key");
    writeFileSync(at(box.data, choice), "off");
    // A copy from an earlier updater can hold one.
    mkdirSync(join(box.backup(), ".seira"), { recursive: true });
    writeFileSync(at(box.backup(), key), "old key");
    const back = box.run(["--rollback", "--yes"]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect([readFileSync(at(box.data, key), "utf8"), readFileSync(at(box.data, choice), "utf8")]).toEqual(["new key", "off"]);
  });

  // GNU tar delays each link with an absolute or `..` target, and then scans its delayed lists once for every hard link
  // (tar 1.34, the server image's) and for every folder (1.35 as well).
  it("extracts the copy without delaying links, so a bun install copies in time linear in its entries", () => {
    const box = install();
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(box.calls().find((call) => call.includes("tar --no-recursion"))).toMatch(/\|\s+tar [^|]*--absolute-names [^|]*-xpf - -C \/to"?$/);
  });

  it("copies a bun install's links and its hard links into the package cache as they are, and writes nothing through a link", () => {
    const box = install();
    const outside = join(box.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "kept"), "kept\n");
    const app = "Project/app/node_modules";
    const cached = ".bun/install/cache/left-pad@1.3.0/index.js";
    const stored = `${app}/.bun/left-pad@1.3.0/node_modules/left-pad/index.js`;
    const links: Record<string, string> = {
      [`${app}/left-pad`]: ".bun/left-pad@1.3.0/node_modules/left-pad",
      [`${app}/.bin/left-pad`]: "../left-pad/index.js",
      [`${app}/.bun/left-pad@1.3.0/node_modules/is-odd`]: "../../is-odd@3.0.1/node_modules/is-odd",
      "Project/app/outside": outside,
      "Project/app/up": "../../../../../outside",
    };
    for (const path of [cached, stored, ...Object.keys(links)]) mkdirSync(dirname(join(box.data, path)), { recursive: true });
    writeFileSync(join(box.data, cached), "module.exports = 1;\n");
    linkSync(join(box.data, cached), join(box.data, stored));
    for (const [path, target] of Object.entries(links)) symlinkSync(target, join(box.data, path));
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const sameShape = (root: string) => {
      for (const [path, target] of Object.entries(links)) expect(readlinkSync(join(root, path)), path).toBe(target);
      expect(statSync(join(root, stored)).ino).toBe(statSync(join(root, cached)).ino);
      expect(statSync(join(root, cached)).nlink).toBe(2);
      expect(readFileSync(join(root, stored), "utf8")).toBe("module.exports = 1;\n");
    };
    sameShape(box.backup());
    expect(tree(outside)).toEqual({ kept: "kept\n" });
    const back = box.run(["--rollback", "--yes"]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    sameShape(box.data);
    expect(tree(outside)).toEqual({ kept: "kept\n" });
  });

  it.skipIf(process.platform !== "linux")("charges disk space for source files and leaves out generated files", () => {
    const box = install({}, { freeKb: 1025 * 1024 });
    const project = join(box.data, ".seira/task-workspaces/bot/thread");
    const modules = join(project, "node_modules");
    mkdirSync(modules, { recursive: true });
    const file = join(project, "input");
    writeFileSync(file, Buffer.alloc(4 * 1024 ** 2, 1));
    const refused = box.run();
    expect(refused.status).toBe(4);
    expect(refused.stdout).toContain("not enough free disk");
    expect(box.calls()).not.toContain("compose stop");
    renameSync(file, join(modules, "installed"));
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(existsSync(join(box.backup(), ".seira/task-workspaces/bot/thread/node_modules"))).toBe(false);
  });

  it("changes nothing when it is run again", () => {
    const box = install();
    expect(box.run().status).toBe(0);
    const calls = box.calls().length;
    const again = box.run();
    expect(again.status).toBe(0);
    expect(again.said).toEqual(["Downloading 0.1.251…", "This server already runs 0.1.251. Nothing to do."]);
    expect(box.calls().slice(calls).some((call) => /^(compose (stop|up)|run|volume (create|rm))/.test(call))).toBe(false);
    expect(box.env()).toBe(`${ENV}SEIRA_IMAGE=${NEW.refs[0]}\n`);
  });

  it("puts back the old image, its settings and the data when the new version never answers", () => {
    const box = install({ behaviour: "silent" });
    const before = tree(box.data);
    const failed = box.run();
    expect(failed.status).toBe(1);
    expect(failed.said.slice(-3)).toEqual([
      "The update to 0.1.251 did not work: it did not answer within 2 seconds.",
      "Putting back the version and the data from before the update…",
      "Your server runs 0.1.250 again, with its data as it was before the update.",
    ]);
    expect(box.env()).toBe(ROLLED_BACK);
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    expect(box.state().containers.seira).toMatchObject({ image: OLD.id, status: "running" });
    expect(box.state().containers.caddy.status).toBe("running");
    expect(box.journal()).toBe(false);
  });

  it("lets a version that has begun to answer finish its three answers after the time to wait is up", () => {
    const box = install();
    const done = box.run([], { env: { SEIRA_UPDATE_WAIT_S: "0" } });
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(box.state().containers.seira).toMatchObject({ image: NEW.id, status: "running" });
  });

  it("says why in the server's own last words when the new version stops as it starts", () => {
    const box = install({ behaviour: "crashes", lastWords: "This data was written by a newer Seira." });
    const failed = box.run();
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("The update to 0.1.251 did not work: it kept stopping as it started (This data was written by a newer Seira.).");
    expect(failed.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
    expect(tree(box.data)["started-by.txt"]).toBe("0.1.250\n0.1.250\n");
  });

  it("runs the new version's doctor on data that stops it from starting, and keeps the update when it then starts", () => {
    const box = install({ behaviour: "repairable", doctor: "repairs" });
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toEqual([
      "Downloading 0.1.251…",
      "Stopping the server and copying its data aside…",
      "Starting 0.1.251…",
      "Waiting for it to answer and to be able to start bots…",
      "Running 0.1.251's doctor on the data before going back…",
      expect.stringMatching(/^The doctor repaired the data \(see .*\)\. Starting 0\.1\.251 once more…$/),
      "Updated from 0.1.250 to 0.1.251.",
      `The data from before the update is kept in the Docker volume ${box.copies()[0]} until the next update.`,
      "To go back to it: ./update.sh --rollback",
    ]);
    // It kept stopping as it started, so it ran in its own container with the server stopped.
    expect(box.state().doctorRuns).toEqual(["run"]);
    expect(box.calls()).toContain("compose run --rm --no-deps -T seira seira doctor --data --fix --json");
    expect(box.state().containers.seira).toMatchObject({ image: NEW.id, status: "running" });
    expect(box.env()).toBe(`${ENV}SEIRA_IMAGE=${NEW.refs[0]}\n`);
  });

  it("rolls back as before when the doctor repairs nothing, or the new version has none", () => {
    for (const target of [{ behaviour: "crashes", doctor: "nothing" }, { behaviour: "crashes" }, { behaviour: "silent", doctor: "nothing" }]) {
      const box = install(target);
      const failed = box.run();
      expect(failed.status, JSON.stringify(target)).toBe(1);
      expect(failed.said).toContain("Running 0.1.251's doctor on the data before going back…");
      expect(failed.stdout).not.toContain("once more");
      expect(failed.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
      expect(box.state().containers.seira.image).toBe(OLD.id);
      // A server still up is asked in its own container; one that stopped, in a one-off container.
      expect(box.state().doctorRuns).toEqual([target.behaviour === "silent" ? "exec" : "run"]);
    }
  });

  it("rolls back when the version the doctor repaired still does not start", () => {
    const box = install({ behaviour: "crashes", doctor: "repairs", lastWords: "still broken" });
    const failed = box.run();
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("once more");
    expect(failed.stdout).toContain("The update to 0.1.251 did not work: it kept stopping as it started (still broken).");
    expect(box.state().containers.seira.image).toBe(OLD.id);
  });

  it.each([
    [{ engine: false }, "no engine can start a bot on it, and one could before"],
    [{ behaviour: "no-caddy" }, "Caddy, which serves it to the internet, did not start again"],
    [{ serves: "0.1.249" }, "it says it is version 0.1.249, not 0.1.251"],
  ])("rolls back a version that answers but lost what worked before: %j", (target, why) => {
    const box = install(target);
    const failed = box.run();
    expect(failed.status, failed.stdout).toBe(1);
    expect(failed.stdout).toContain(`The update to 0.1.251 did not work: ${why}.`);
    expect(box.state().containers.seira.image).toBe(OLD.id);
    expect(box.env()).toBe(ROLLED_BACK);
  });

  it("does not hold a missing engine against the new version when none worked before", () => {
    const box = install({ engine: false });
    box.setState({ images: [{ ...OLD, engine: false }, { ...NEW, engine: false }] });
    expect(box.run().status).toBe(0);
  });

  it("stops before touching the server when the image cannot be downloaded, the disk is short, or the Compose file is an old one", () => {
    for (const [extra, words] of [
      [{ failPull: true }, `Could not download ${NEW.refs[0]}`],
      [{ dataKb: 4_000_000, freeKb: 3_000_000 }, "There is not enough free disk for a copy of the data: it needs about 5320 MB and 2929 MB are free."],
      [{ composeReadsPin: false }, "does not take its image from SEIRA_IMAGE"],
    ] as const) {
      const box = install({}, extra);
      const refused = box.run();
      expect(refused.status, words).toBe(4);
      expect(refused.stdout).toContain(words);
      expect(refused.stdout).toContain("Nothing was changed.");
      expect(box.calls().some((call) => /^compose (stop|up)/.test(call))).toBe(false);
      expect(box.env()).toBe(ENV);
      expect(box.journal()).toBe(false);
    }
  });

  it("starts the server again as it was when the copy of the data fails", () => {
    const box = install({}, { failCopy: true });
    const before = tree(box.data);
    const refused = box.run();
    expect(refused.status).toBe(4);
    expect(refused.said.at(-1)).toMatch(/^Copying the data aside failed, .* Nothing was changed, and the server was started again\.$/);
    expect(box.state().containers.seira).toMatchObject({ image: OLD.id, status: "running" });
    expect(box.copies()).toEqual([]);
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
  });

  it("refuses a second update while one runs, an image built on the machine, and a channel record that names no pinned image", () => {
    const busy = install();
    mkdirSync(join(busy.deploy, ".update", "lock"), { recursive: true });
    writeFileSync(join(busy.deploy, ".update", "lock", "pid"), String(process.pid));
    const second = busy.run();
    expect(second.status).toBe(3);
    expect(second.stdout).toContain(`An update is already running here (process ${process.pid}).`);
    expect(existsSync(join(busy.deploy, ".update", "lock"))).toBe(true);

    const built = install();
    built.setState({ images: [{ ...OLD, refs: [`${REPO}:latest`] }, NEW] });
    const refused = built.run();
    expect(refused.status).toBe(4);
    expect(refused.stdout).toContain("runs an image built on this machine");
    expect(built.run(["--replace-local-build"]).status).toBe(0);

    const unpinned = install();
    writeFileSync(join(unpinned.root, "stable.json"), JSON.stringify({ version: "0.1.251", image: `${REPO}:latest` }));
    expect(unpinned.run().stdout).toContain("The stable channel names no image this script accepts. Nothing was changed.");
  });

  it("takes over a lock whose update is gone", () => {
    const box = install();
    mkdirSync(join(box.deploy, ".update", "lock"), { recursive: true });
    writeFileSync(join(box.deploy, ".update", "lock", "pid"), "999999");
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
  });

  it("waits for a lock that names no process yet, and takes over one left that way for more than a minute", () => {
    const box = install();
    const lock = join(box.deploy, ".update", "lock");
    mkdirSync(lock, { recursive: true });
    const starting = box.run();
    expect(starting.status, starting.stdout + starting.stderr).toBe(3);
    expect(starting.said).toEqual(["An update is starting here. Wait for it to finish."]);
    expect(readdirSync(lock)).toEqual([]);
    expect(box.copies()).toEqual([]);

    const past = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, past, past);
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(existsSync(lock)).toBe(false);
  });

  // As the real-server check's step 6 runs it: killed while it waits for a version that never answers, then a `yes`
  // piped in. Its health checks run `docker compose exec`, which forwards standard input to the container: the answer
  // must still reach the question, and the old image, the data and .env (on a version tag) come back exactly.
  it("after an update killed while it waits, a piped yes puts the old image, the data and .env back", () => {
    const box = install({ behaviour: "silent" }, {
      images: [{ ...OLD, refs: [...OLD.refs, `${REPO}:v0.1.250`] }, { ...NEW, behaviour: "silent" }],
      signalOn: { match: "/api/health\"", signal: "SIGKILL" },
    });
    writeFileSync(join(box.deploy, ".env"), `${ENV}SEIRA_IMAGE=${REPO}:v0.1.250\n`, { mode: 0o600 });
    const envBefore = box.env();
    const before = tree(box.data);
    expect(box.run().signal).toBe("SIGKILL");
    expect(box.journal()).toBe(true);
    expect(box.state().containers.seira.image).toBe(NEW.id);
    const unanswered = box.run([], { input: "" });
    expect(unanswered.status, unanswered.stdout).toBe(4);
    expect(box.state().containers.seira.image).toBe(NEW.id);
    const yes = box.run([], { input: "yes\n" });
    expect(yes.said.at(-1), yes.stdout).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
    expect(yes.status).toBe(1);
    expect(box.state().containers.seira.image).toBe(OLD.id);
    expect(box.env()).toBe(envBefore);
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    expect(box.journal()).toBe(false);
  });

  it("asks before it undoes an update an earlier run left unhealthy, says what that loses, and changes nothing without a yes", () => {
    const box = install({ behaviour: "silent" }, { signalOn: { step: "compose up", signal: "SIGKILL" } });
    const before = tree(box.data);
    const killed = box.run();
    expect(killed.signal).toBe("SIGKILL");
    expect(box.journal()).toBe(true);
    expect(box.env()).toContain("SEIRA_IMAGE=");
    const next = box.run(["--check"]);
    expect(next.status).toBe(0);
    expect(next.stdout).toContain("An earlier update did not finish.");
    expect(box.journal()).toBe(true);
    // The new version has been running on the data since: nothing may take that away unasked.
    const since = tree(box.data);
    for (const unanswered of [box.run(), box.run([], { input: "no\n" }), box.run(["--rollback"])]) {
      expect(unanswered.status, unanswered.stdout).toBe(4);
      expect(unanswered.stdout).toMatch(/An earlier update to 0\.1\.251, started \S+Z, did not finish/);
      expect(unanswered.stdout).toContain("Everything made on this server since then (chats, files, settings) is lost.");
      expect(unanswered.said.at(-1)).toContain("Nothing was changed.");
      expect(tree(box.data)).toEqual(since);
      expect(box.journal()).toBe(true);
    }
    const repaired = box.run([], { input: "yes\n" });
    expect(repaired.said.slice(-3)).toEqual([
      "Going back, as asked.",
      "Putting back the version and the data from before the update…",
      "Your server runs 0.1.250 again, with its data as it was before the update.",
    ]);
    expect(repaired.status).toBe(1);
    expect(box.env()).toBe(ROLLED_BACK);
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    expect(box.state().containers.seira.image).toBe(OLD.id);
  });

  it("keeps a new version that turned out healthy when the update was killed while waiting for it", () => {
    const box = install({}, { signalOn: { match: "/api/health\"", signal: "SIGKILL" } });
    expect(box.run().signal).toBe("SIGKILL");
    const next = box.run();
    expect(next.status).toBe(0);
    expect(next.said.slice(0, 2)).toEqual(["The last update was interrupted after the new version had started, and it is healthy.", "Updated from 0.1.250 to 0.1.251."]);
    expect(next.said.at(-1)).toBe("This server already runs 0.1.251. Nothing to do.");
    expect(box.state().containers.seira.image).toBe(NEW.id);
  });

  it("on Ctrl-C while copying, starts the server again with nothing changed; while waiting, puts the old version back", () => {
    const copying = install({}, { signalOn: { match: "tar --no-recursion ", signal: "SIGINT" } });
    const stopped = copying.run();
    expect(stopped.status).toBe(130);
    expect(stopped.stdout).toContain("The update stopped while it copied the data aside. Nothing was changed, and the server was started again.");
    expect(copying.state().containers.seira).toMatchObject({ image: OLD.id, status: "running" });
    expect(copying.env()).toBe(ENV);
    expect(copying.journal()).toBe(false);

    const waiting = install({}, { signalOn: { match: "/api/health\"", signal: "SIGTERM" } });
    const before = tree(waiting.data);
    const back = waiting.run();
    expect(back.status).toBe(1);
    expect(back.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
    expect(waiting.env()).toBe(ROLLED_BACK);
    expect(tree(waiting.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
  });

  it("goes back on request after a good update, once, and only after a typed yes", () => {
    const box = install();
    const before = tree(box.data);
    expect(box.run().status).toBe(0);
    writeFileSync(join(box.data, ".seira", "bots.json"), "[]");
    const declined = box.run(["--rollback"], { input: "no\n" });
    expect(declined.status).toBe(4);
    expect(box.state().containers.seira.image).toBe(NEW.id);
    const back = box.run(["--rollback"], { input: "yes\n" });
    expect(back.status, back.stdout).toBe(0);
    expect(back.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    expect(box.env()).toBe(ROLLED_BACK);
    expect(box.run(["--rollback", "--yes"]).stdout).toContain("There is no earlier update to go back from.");
  });

  describe("after a clone to or from another server", () => {
    const record = (box: ReturnType<typeof install>) => join(box.data, ".seira", "clone-move.json");

    it.each([["frozen", "frozen"], ["staged", "revoked"], [null, "frozen"]])("goes back only with the record it had: %s in the copy, %s now", (before, after) => {
      const box = install();
      if (before) writeFileSync(record(box), before);
      expect(box.run().status).toBe(0);
      writeFileSync(record(box), after);
      const left = tree(box.data), env = box.env();
      const back = box.run(["--rollback", "--yes"]);
      if (before === after) {
        expect(back.status, back.stdout).toBe(0);
        expect(box.state().containers.seira.image).toBe(OLD.id);
        return;
      }
      expect(back.status, back.stdout).toBe(4);
      expect(back.said.at(-1)).toContain("would let both servers work");
      expect(tree(box.data)).toEqual({ ...left, "started-by.txt": "0.1.250\n0.1.251\n0.1.251\n" });
      expect(box.env()).toBe(env);
      expect(box.state().containers.seira).toMatchObject({ image: NEW.id, status: "running" });
      expect(box.copies()).toHaveLength(1);
      expect([box.journal(), box.last()]).toEqual([false, true]);
    });

    it("refuses a record that is a link", () => {
      const box = install();
      writeFileSync(record(box), "frozen");
      expect(box.run().status).toBe(0);
      renameSync(record(box), `${record(box)}.real`);
      symlinkSync("clone-move.json.real", record(box));
      expect(box.run(["--rollback", "--yes"]).status).toBe(4);
    });

    it("forgets an unfinished update that can't be undone, so the next one can go ahead", () => {
      const box = install({ behaviour: "silent" }, { failRestore: true });
      expect(box.run().status).toBe(2);
      box.setState({ failRestore: false });
      writeFileSync(record(box), "frozen");
      const back = box.run(["--rollback", "--yes"]);
      expect(back.status, back.stdout).toBe(2);
      expect(readFileSync(record(box), "utf8")).toBe("frozen");
      expect(box.state().containers.seira.image).toBe(NEW.id);
      expect([box.journal(), box.last()]).toEqual([false, true]);
      const next = box.run();
      expect(next.stdout).toContain("Nothing to do.");
      expect(box.run(["--rollback", "--yes"]).status).toBe(4);
    });

    it("puts nothing back when the records can't be compared", () => {
      const box = install();
      expect(box.run().status).toBe(0);
      box.setState({ failCompare: true });
      const left = tree(box.data);
      const back = box.run(["--rollback", "--yes"]);
      expect(back.status).toBe(2);
      expect(back.stdout).toContain("could not be put back");
      expect(tree(box.data)).toEqual(left);
      expect(box.journal()).toBe(true);
    });

    it.each([true, false])("starts the old version without its copy only on a folder that has no record: %s", (held) => {
      const box = install();
      expect(box.run().status).toBe(0);
      if (held) writeFileSync(record(box), "frozen");
      rmSync(box.backup(), { recursive: true });
      const back = box.run(["--rollback", "--yes"]);
      expect(back.status).toBe(held ? 4 : 2);
      expect(box.state().containers.seira.image).toBe(held ? NEW.id : OLD.id);
    });
  });

  it("treats an image of another repository as built on this machine", () => {
    const FOREIGN = "ghcr.io/otherapp/otherapp";
    const foreign = { ...OLD, refs: [`${FOREIGN}:latest`, `${FOREIGN}@${id("1")}`] };
    const box = install({}, { defaultImage: `${FOREIGN}:latest`, images: [foreign, NEW] });
    const refused = box.run();
    expect(refused.status).toBe(4);
    expect(refused.stdout).toContain("runs an image built on this machine");
  });

  // A released version's own tag, or a digest, never moves: .env comes back byte for byte. Only a moving tag (`stable`,
  // `latest`, or none) is replaced by the digest of the version that ran.
  it("puts .env back exactly when it named a tag that does not move", () => {
    for (const named of [`${REPO}:v0.1.250`, OLD.refs[1]!]) {
      const box = install({}, { images: [{ ...OLD, refs: [...OLD.refs, `${REPO}:v0.1.250`] }, NEW] });
      writeFileSync(join(box.deploy, ".env"), `${ENV}SEIRA_IMAGE=${named}\n`, { mode: 0o600 });
      const before = box.env();
      expect(box.run().status).toBe(0);
      expect(box.env()).not.toBe(before);
      const back = box.run(["--rollback", "--yes"]);
      expect(back.status, back.stdout).toBe(0);
      expect(box.env(), named).toBe(before);
    }
    const moving = install();
    writeFileSync(join(moving.deploy, ".env"), `${ENV}SEIRA_IMAGE=${REPO}:stable\n`);
    expect(moving.run().status).toBe(0);
    expect(moving.run(["--rollback", "--yes"]).status).toBe(0);
    expect(moving.env()).toBe(`${ENV}SEIRA_IMAGE=${OLD.refs[1]}\n`);
  });

  // A hardened server answers `seira doctor` without a session with a refusal, so before the server's own count
  // the check that a bot can still start never ran there.
  it("checks a hardened version's engines with the server's own count, where doctor is refused", () => {
    const hardened = { counts: true, doctor: false };
    const lost = install({ ...hardened, engine: false });
    lost.setState({ images: [{ ...OLD, ...hardened }, { ...NEW, ...hardened, engine: false }] });
    const failed = lost.run();
    expect(failed.status, failed.stdout).toBe(1);
    expect(failed.stdout).toContain("The update to 0.1.251 did not work: no engine can start a bot on it, and one could before.");
    const kept = install(hardened);
    kept.setState({ images: [{ ...OLD, ...hardened }, { ...NEW, ...hardened }] });
    expect(kept.run().status).toBe(0);
    expect(kept.state().containers.seira.image).toBe(NEW.id);
  });

  it("moves an install the installer made with Caddy in the server's network to the current files, and back on rollback", () => {
    const box = install();
    const oldCompose = `# Written by Seira's installer (deploy/install.sh), and written again each time it runs.
name: seira
services:
  seira:
    image: \${SEIRA_IMAGE:?run the installer again}
  caddy:
    image: caddy:2
    network_mode: "service:seira"
`;
    const oldCaddyfile = "{$DOMAIN} {\n\treverse_proxy 127.0.0.1:8799\n}\n";
    writeFileSync(join(box.deploy, "compose.yaml"), oldCompose);
    writeFileSync(join(box.deploy, "Caddyfile"), oldCaddyfile);
    expect(box.run(["--check"]).stdout).toContain("It would also move Caddy to its own container");
    // Under umask 000, as a root shell may have it: the files root starts from are still the owner's alone to change.
    const done = box.run([], { umask: "000" });
    expect(done.status, done.stdout).toBe(0);
    expect(done.said).toContain("Caddy moves to its own container, so HTTPS stays up whenever the server restarts on its own.");
    for (const file of ["compose.yaml", "Caddyfile"]) expect((statSync(join(box.deploy, file)).mode & 0o777).toString(8), file).toBe("644");
    expect((statSync(join(box.deploy, ".update")).mode & 0o777).toString(8)).toBe("700");
    const compose = readFileSync(join(box.deploy, "compose.yaml"), "utf8");
    expect(compose).not.toContain("network_mode");
    expect(compose).toContain("- edge:/run/seira");
    expect(readFileSync(join(box.deploy, "Caddyfile"), "utf8")).toContain("reverse_proxy unix//run/seira/http.sock");
    expect(box.run(["--rollback", "--yes"]).status).toBe(0);
    expect(readFileSync(join(box.deploy, "compose.yaml"), "utf8")).toBe(oldCompose);
    expect(readFileSync(join(box.deploy, "Caddyfile"), "utf8")).toBe(oldCaddyfile);
    expect(box.env()).toBe(ROLLED_BACK);
  });

  it("says how to move this repository's docker-compose.yml when it still has Caddy in the server's network", () => {
    const box = install();
    writeFileSync(join(box.deploy, "docker-compose.yml"), 'services:\n  caddy:\n    network_mode: "service:seira"\n');
    expect(box.run(["--check"]).stdout).toContain("git pull brings the current one");
    const done = box.run();
    expect(done.status).toBe(0);
    expect(done.stdout).toContain("Note: this docker-compose.yml runs Caddy in the server's network");
    expect(readFileSync(join(box.deploy, "docker-compose.yml"), "utf8")).toContain("network_mode");
  });

  it("changes nothing in a checkout whose server still runs as the service of v0.1.181 and older, and names the section that moves it", () => {
    const box = install({}, { containers: { [LEGACY_SERVICE]: { id: "legacy-1", image: OLD.id, status: "running", restarts: 0 }, caddy: { id: "caddy-1", status: "running" } } });
    for (const args of [[], ["--check"]]) {
      const refused = box.run(args);
      expect(refused.status, args.join(" ")).toBe(4);
      expect(refused.stdout).toContain("still runs under the service name of Seira v0.1.181 and older, so nothing was changed.");
      expect(refused.stdout).toContain('the section "Moving a server installed before v0.1.182" says: https://github.com/seira-bot/seira/blob/main/docs/self-hosting.md#moving-a-server-installed-before-v01182');
      expect(refused.stdout).not.toContain("no server yet");
    }
    expect(box.env()).toBe(ENV);
    expect(existsSync(join(box.deploy, ".update"))).toBe(false);
    expect(box.calls().filter((call) => /^(pull|compose (stop|up)|run |volume create)/.test(call))).toEqual([]);
    expect(box.state().containers[LEGACY_SERVICE]).toMatchObject({ status: "running" });

    // A checkout whose server was never started still hears how to start it.
    const empty = install({}, { containers: { seira: null, caddy: null } });
    expect(empty.run().stdout).toContain("This install has no server yet. Start it once first: docker compose up -d");
  });

  it("puts the old version back when Docker cannot start the new one at all", () => {
    const box = install({}, { failUp: NEW.id });
    const failed = box.run();
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("Docker could not start 0.1.251");
    expect(failed.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
    expect(box.state().containers.seira).toMatchObject({ image: OLD.id, status: "running" });
    expect(box.env()).toBe(ROLLED_BACK);
  });

  it("when the data cannot be put back: leaves the data and the copy as they are, keeps the journal, and tries again only when asked", () => {
    const box = install({ behaviour: "silent" }, { failRestore: true });
    const before = tree(box.data);
    const failed = box.run();
    expect(failed.status).toBe(2);
    expect(failed.stdout).toContain(`The data could not be put back from the Docker volume ${box.copies()[0]}`);
    expect(failed.said.at(-1)).toContain("./update.sh --rollback tries again");
    // Nothing half-restored, no old version started on the data the new one left, and nothing forgotten.
    const left = tree(box.data);
    expect(left).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.251\n" });
    expect(tree(box.backup())).toEqual(before);
    expect(box.state().containers.seira.status).toBe("exited");
    expect(box.env()).toBe(`${ENV}SEIRA_IMAGE=${NEW.refs[0]}\n`);
    expect(box.journal()).toBe(true);

    // The next update neither replaces the copy nor touches the data until someone says yes.
    box.setState({ failRestore: false });
    const next = box.run();
    expect(next.status).toBe(4);
    expect(next.stdout).toContain("was being undone, and putting its data back did not finish.");
    expect(tree(box.data)).toEqual(left);
    expect(tree(box.backup())).toEqual(before);
    expect(box.calls().filter((call) => call.includes("tar --no-recursion"))).toHaveLength(1);

    const back = box.run(["--rollback", "--yes"]);
    expect(back.status, back.stdout).toBe(0);
    expect(back.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    expect(box.env()).toBe(ROLLED_BACK);
    expect(box.journal()).toBe(false);
  });

  it("when the data cannot be put back at first: a restore later also clears the leftovers of an earlier restore", () => {
    const box = install({ behaviour: "silent" }, { failRestore: true });
    const before = tree(box.data);
    expect(box.run().status).toBe(2);
    for (const name of [".seira-restore", ".seira-replaced"]) {
      mkdirSync(join(box.data, name));
      writeFileSync(join(box.data, name, "messages.db"), "leftover");
    }
    box.setState({ failRestore: false });
    const back = box.run(["--rollback", "--yes"]);
    expect(back.status, back.stdout).toBe(0);
    expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    for (const name of [".seira-restore", ".seira-replaced"]) expect(existsSync(join(box.data, name)), name).toBe(false);
  });

  it("updates a --tunnel install without a Caddy, a Caddyfile or an address check, and keeps its settings", () => {
    const tunnelEnv = "SEIRA_ACCESS=tunnel\nSEIRA_SIGNIN_EMAILS=owner@example.test\n";
    const box = install({}, { containers: { seira: { id: "seira-1", image: OLD.id, status: "running", restarts: 0 } } });
    const tunnelCompose = "# Written by Seira's installer (deploy/install.sh)\nname: seira\nservices:\n  seira:\n    image: ${SEIRA_IMAGE:?run the installer again}\n";
    writeFileSync(join(box.deploy, ".env"), tunnelEnv);
    writeFileSync(join(box.deploy, "compose.yaml"), tunnelCompose);
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(box.env()).toBe(`${tunnelEnv}SEIRA_IMAGE=${NEW.refs[0]}\n`);
    expect(readFileSync(join(box.deploy, "compose.yaml"), "utf8")).toBe(tunnelCompose);
    expect(existsSync(join(box.deploy, "Caddyfile"))).toBe(false);
    expect(box.calls().some((call) => call.includes("caddy") || call.includes("https://"))).toBe(false);
  });

  it("moves a --tunnel install to the installer's tunnel compose file, never to one with Caddy", () => {
    const box = install({}, { containers: { seira: { id: "seira-1", image: OLD.id, status: "running", restarts: 0 } } });
    writeFileSync(join(box.deploy, ".env"), "SEIRA_ACCESS=tunnel\n");
    writeFileSync(join(box.deploy, "compose.yaml"), `# Written by Seira's installer (deploy/install.sh)\nservices:\n  seira:\n    image: x\n  caddy:\n    network_mode: "service:seira"\n`);
    writeFileSync(join(box.deploy, "Caddyfile"), "{$DOMAIN} {\n}\n");
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const compose = readFileSync(join(box.deploy, "compose.yaml"), "utf8");
    expect(compose).toContain("SEIRA_ACCESS: ${SEIRA_ACCESS:?run the installer again}");
    for (const text of ["caddy", "ports:", "network_mode"]) expect(compose, text).not.toContain(text);
  });

  it("updates to a named version, and --check changes nothing", () => {
    const box = install();
    const check = box.run(["--check"]);
    expect(check.said).toEqual(["This server runs 0.1.250.", "./update.sh would update it to 0.1.251."]);
    expect(box.calls().some((call) => /^(pull|compose (stop|up)|run|volume)/.test(call))).toBe(false);
    expect(existsSync(join(box.deploy, ".update"))).toBe(false);
    const done = box.run(["--version", "v0.1.251"]);
    expect(done.status, done.stdout).toBe(0);
    expect(box.calls()).toContain(`pull -q ${REPO}:v0.1.251`);
    expect(box.env()).toBe(`${ENV}SEIRA_IMAGE=${NEW.refs[0]}\n`);
  });

  it("reads the version from the record's top level, whatever its history holds", () => {
    const box = install();
    writeFileSync(join(box.root, "stable.json"), stableRecord("0.1.251", NEW.refs[0]!, ["0.1.250", "0.1.249", "0.1.248"]));
    const done = box.run();
    expect(done.status, done.stdout).toBe(0);
    expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
    // Keys in any order, on one line, with the history before the version.
    const again = install();
    writeFileSync(join(again.root, "stable.json"), JSON.stringify({ history: [{ version: "0.1.251" }, { version: "0.1.240" }], image: NEW.refs[0], version: "0.1.251" }));
    expect(again.run().said).toContain("Updated from 0.1.250 to 0.1.251.");
    // A record whose top level names no version is refused, not read from its history.
    const bare = install();
    writeFileSync(join(bare.root, "stable.json"), JSON.stringify({ image: NEW.refs[0], history: [{ version: "0.1.251" }] }));
    const refused = bare.run();
    expect(refused.status).toBe(4);
    expect(refused.stdout).toContain("The stable channel names no image this script accepts.");
  });

  it("carries on when the terminal closes in the middle of an update", () => {
    const box = install({}, { signalOn: { match: "/api/health\"", signal: "SIGHUP" } });
    const done = box.run();
    expect(done.signal).toBe(null);
    expect(done.status, done.stdout).toBe(0);
    expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(box.state().containers.seira.image).toBe(NEW.id);
    expect(box.journal()).toBe(false);
  });

  it("on Ctrl-C while it looks at an earlier run's unfinished update, changes nothing", () => {
    const box = install({ behaviour: "silent" }, { signalOn: { step: "compose up", signal: "SIGKILL" } });
    expect(box.run().signal).toBe("SIGKILL");
    const since = tree(box.data);
    box.setState({ signalOn: { match: "State.Status", signal: "SIGINT" } });
    const stopped = box.run([], { input: "yes\n" });
    expect(stopped.status).toBe(130);
    expect(stopped.said.slice(-2)).toEqual(["Interrupted.", "Nothing was changed."]);
    expect(box.journal()).toBe(true);
    expect(tree(box.data)).toEqual(since);
    expect(box.calls().some((call) => call.includes(".seira-restore"))).toBe(false);
  });

  it("keeps the server as it is when an earlier update is left unfinished and the owner says keep", () => {
    const box = install({ behaviour: "silent" }, { signalOn: { match: "/api/health\"", signal: "SIGKILL" } });
    expect(box.run().signal).toBe("SIGKILL");
    const kept = box.run([], { input: "keep\n" });
    expect(kept.status, kept.stdout).toBe(0);
    expect(kept.stdout).toContain("Left as it is.");
    expect(kept.said.at(-1)).toBe("This server already runs 0.1.251. Nothing to do.");
    expect(box.state().containers.seira.image).toBe(NEW.id);
    expect(box.journal()).toBe(false);
    expect(box.last()).toBe(true);
  });

  it("starts no version older than the oldest supported one, whatever names it, with --allow-older too", () => {
    const FLOOR = { id: id("c"), refs: [`${REPO}@${id("3")}`, `${REPO}:v0.1.199`], version: "0.1.199", local: false, engine: true };
    const TOO_OLD = { id: id("d"), refs: [`${REPO}@${id("4")}`, `${REPO}:v0.1.198`, `${REPO}:v0.1.260`], version: "0.1.198", local: false, engine: true };
    const why = "0.1.198 is older than 0.1.199, the oldest version that this update.sh can start, also with --allow-older.";
    const images = { images: [OLD, NEW, FLOOR, TOO_OLD] };
    // By its version, by its image alone, and by a tag that says another version than the image's own label.
    for (const named of [["--version", "0.1.198"], ["--image", TOO_OLD.refs[0]!], ["--version", "0.1.260"]]) {
      for (const agreed of [[], ["--allow-older"]]) {
        const box = install({}, images);
        const refused = box.run([...named, ...agreed]);
        expect(refused.status, refused.stdout).toBe(4);
        expect(refused.said.at(-1)).toBe(`${why} Nothing was changed.`);
        expect(box.calls().some((call) => /^(compose (stop|up)|run|volume create)/.test(call))).toBe(false);
        expect(box.env()).toBe(ENV);
        expect(box.journal()).toBe(false);
        expect(box.copies()).toEqual([]);
      }
    }
    const asked = install({}, images);
    expect(asked.run(["--check", "--version", "0.1.198", "--allow-older"]).stdout).toContain(`${why}\n./update.sh would change nothing.\n`);
    expect(asked.run(["--print-target", "--version", "0.1.198"]).status).toBe(4);
    const oldest = install({}, images);
    const told = oldest.run(["--version", "0.1.199", "--allow-older"]);
    expect(told.status, told.stdout).toBe(0);
    expect(told.said).toContain("Updated from 0.1.250 to 0.1.199.");
  });

  it("goes back to an unsupported version that ran before, although it does not give the name Seira", () => {
    const before = { ...OLD, version: "0.1.182", app: "an earlier name" };
    const failed = install({ behaviour: "silent" });
    failed.setState({ images: [before, { ...NEW, behaviour: "silent" }] });
    const undone = failed.run();
    expect(undone.status, undone.stdout).toBe(1);
    expect(undone.said.at(-1)).toBe("Your server runs 0.1.182 again, with its data as it was before the update.");
    const asked = install();
    asked.setState({ images: [before, NEW] });
    expect(asked.run().status).toBe(0);
    const back = asked.run(["--rollback", "--yes"]);
    expect(back.status, back.stdout).toBe(0);
    expect(back.said.at(-1)).toBe("Your server runs 0.1.182 again, with its data as it was before the update.");
    // A new version must give the name.
    const nameless = install();
    nameless.setState({ images: [OLD, { ...NEW, app: "an earlier name" }] });
    const refused = nameless.run([], { env: { SEIRA_UPDATE_WAIT_S: "2" } });
    expect(refused.status, refused.stdout).toBe(1);
    expect(refused.stdout).toContain("The update to 0.1.251 did not work: it did not answer within");
  });

  it("never goes to an older version unless told to, judged by the version the server says it is", () => {
    // 0.1.252 runs, and stable is still 0.1.251.
    const newer = install();
    newer.setState({ images: [{ ...OLD, version: "0.1.252" }, NEW] });
    const refused = newer.run();
    expect(refused.status).toBe(5);
    expect(refused.stdout).toContain("This server runs 0.1.252, which is newer than 0.1.251.");
    expect(refused.said.at(-1)).toContain("Nothing was changed. To go ahead anyway, with the data copied first: ./update.sh --allow-older");
    expect(newer.calls().some((call) => /^(compose (stop|up)|run)/.test(call))).toBe(false);
    expect(newer.env()).toBe(ENV);
    expect(newer.journal()).toBe(false);
    expect(newer.copies()).toEqual([]);
    expect(newer.run(["--check"]).stdout).toContain("./update.sh would change nothing without --allow-older.");
    const told = newer.run(["--allow-older"]);
    expect(told.status, told.stdout).toBe(0);
    expect(told.said).toContain("Updated from 0.1.252 to 0.1.251.");

    // A build of main (`latest`) is labelled with the branch; it says the version of the release it was built after.
    const main = install();
    main.setState({ images: [{ ...OLD, version: undefined, label: "main", serves: "0.1.251" }, NEW] });
    const same = main.run();
    expect(same.status).toBe(5);
    expect(same.stdout).toContain("This server runs a build of main that says 0.1.251, and may hold changes made after 0.1.251 was released.");
    const behind = install();
    behind.setState({ images: [{ ...OLD, version: undefined, label: "main", serves: "0.1.250" }, NEW] });
    const moved = behind.run();
    expect(moved.status, moved.stdout).toBe(0);
    expect(behind.state().containers.seira.image).toBe(NEW.id);
  });

  it("does not copy the data until the server has stopped, and drops a copy that does not match", () => {
    for (const [extra, words] of [
      [{ failStop: true }, "The server could not be stopped"],
      [{ corruptCopy: true }, "Copying the data aside failed, or the copy did not match the data"],
    ] as const) {
      const box = install({}, extra);
      const before = tree(box.data);
      const refused = box.run();
      expect(refused.status, words).toBe(4);
      expect(refused.said.at(-1)).toContain(words);
      expect(refused.said.at(-1)).toContain("Nothing was changed, and the server was started again.");
      expect(box.state().containers.seira.image).toBe(OLD.id);
      expect(box.env()).toBe(ENV);
      expect(box.copies()).toEqual([]);
      expect(box.journal()).toBe(false);
      if ("failStop" in extra) expect(box.calls().some((call) => call.includes("tar --no-recursion"))).toBe(false);
      else expect(tree(box.data)).toEqual({ ...before, "started-by.txt": "0.1.250\n0.1.250\n" });
    }
  });

  it("keeps the copy from the update before until the next copy has been checked", () => {
    const NEWER = { id: id("c"), refs: [`${REPO}@${id("3")}`, `${REPO}:v0.1.252`], version: "0.1.252", local: false, engine: true };
    const box = install();
    expect(box.run().status).toBe(0);
    const [first] = box.copies();
    box.setState({ images: [...box.state().images, NEWER] });
    writeFileSync(join(box.root, "stable.json"), stableRecord("0.1.252", NEWER.refs[0]!, ["0.1.251"]));
    box.setState({ corruptCopy: true });
    expect(box.run().status).toBe(4);
    expect(box.copies()).toEqual([first]);
    expect(box.last()).toBe(true);
    const done = box.run();
    expect(done.status, done.stdout).toBe(0);
    expect(done.said).toContain("Updated from 0.1.251 to 0.1.252.");
    expect(box.copies()).toHaveLength(1);
    expect(box.copies()[0]).not.toBe(first);
  });

  it("takes the newest release until a first version is made stable, and stops on a channel it cannot reach", () => {
    const box = install();
    rmSync(join(box.root, "stable.json"));
    writeFileSync(join(box.root, "newest.json"), JSON.stringify({ tag_name: "v0.1.251", html_url: "https://example.test/release", assets: [{ name: "x", version: "9.9.9" }] }));
    const done = box.run();
    expect(done.status, done.stdout).toBe(0);
    expect(done.said[0]).toBe("No version has been made stable yet, so this takes the newest release, 0.1.251.");
    expect(box.calls()).toContain(`pull -q ${REPO}:v0.1.251`);
    expect(box.env()).toBe(`${ENV}SEIRA_IMAGE=${NEW.refs[0]}\n`);

    const unreachable = install();
    const refused = unreachable.run([], { env: { SEIRA_STABLE_URL: "http://127.0.0.1:9/stable.json" } });
    expect(refused.status).toBe(4);
    expect(refused.stdout).toContain("Could not read the stable channel");
    expect(unreachable.calls().some((call) => call.startsWith("pull"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("says plainly that the install folder cannot be written, and changes nothing", () => {
    const box = install();
    chmodSync(box.deploy, 0o555);
    try {
      const refused = box.run();
      expect(refused.status).toBe(4);
      expect(refused.stdout).toContain("cannot be written by this user");
    } finally {
      chmodSync(box.deploy, 0o755);
    }
  });
});

describe.skipIf(!posix)("deploy/update.sh in the installer's folder, after an update", () => {
  const TUNNEL = "# Written by Seira's installer (deploy/install.sh)\nname: seira\nservices:\n  seira:\n    image: ${SEIRA_IMAGE:?run the installer again}\n";
  const REFRESHED = /^update\.sh and update-runner\.sh /;
  const AGAIN = ["Downloading 0.1.251…", "This server already runs 0.1.251. Nothing to do."];
  const NOW = "update.sh and update-runner.sh are now those of 0.1.251.";
  const BUTTON = "The Update server button runs them too.";

  /** An install the installer made with --tunnel (no Caddy), whose 0.1.251 tag holds the scripts given (null: none).
   * Its update-runner.sh, by default, takes --keep-settings, notes each --install and places the button's copies as the
   * real one does.
   * `root` makes `id -u` say 0 (true) or 1000 (false). `current`: the folder has the 0.1.251 scripts already. */
  function installer(options: { update?: string | null; runner?: string | null; button?: boolean; root?: boolean; current?: boolean; state?: Record<string, unknown> } = {}) {
    const box = install({}, { containers: { seira: { id: "seira-1", image: OLD.id, status: "running", restarts: 0 } }, ...options.state });
    writeFileSync(join(box.deploy, ".env"), "SEIRA_ACCESS=tunnel\n");
    writeFileSync(join(box.deploy, "compose.yaml"), TUNNEL);
    const installed = join(box.root, "runner-args");
    const places = 'case "$2" in --keep-settings) ;; *) echo "Unknown option: $2" >&2; exit 1 ;; esac\n'
      + 'mkdir -p "$SEIRA_UPDATE_STATE_DIR" "$SEIRA_SBIN_DIR" && cp "${4:-.}/update.sh" "$SEIRA_UPDATE_STATE_DIR/update.sh" && cp "$0" "$SEIRA_SBIN_DIR/seira-update-runner"\n';
    const files: Record<string, string | null> = {
      "update.sh": options.update === undefined ? `${readFileSync(SCRIPT, "utf8")}# 0.1.251\n` : options.update,
      "update-runner.sh": options.runner === undefined ? `#!/bin/sh\nprintf '%s\\n' "$*" >> "${installed}"\n${places}` : options.runner,
    };
    for (const [name, text] of Object.entries(files)) {
      if (text === null) rmSync(join(box.source, "deploy", name));
      else writeFileSync(join(box.source, "deploy", name), text);
      if (options.current && text !== null) writeFileSync(join(box.deploy, name), text, { mode: 0o755 });
    }
    if (options.button) {
      mkdirSync(join(box.runnerState, "status"), { recursive: true });
      writeFileSync(join(box.runnerState, "status", "runner"), `layout=installer\ndir=${box.deploy}\nheld=no\nrelease=yes\nops=yes\nprobe=yes\n`);
    }
    if (options.root !== undefined) {
      writeFileSync(join(box.root, "bin", "id"), `#!/bin/sh\n[ "$1" = -u ] && { echo ${options.root ? 0 : 1000}; exit 0; }\nexec /usr/bin/id "$@"\n`);
      chmodSync(join(box.root, "bin", "id"), 0o755);
    }
    const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);
    return {
      ...box, files, places,
      own: (name: string) => readFileSync(join(box.deploy, name), "utf8"),
      installs: () => (existsSync(installed) ? readFileSync(installed, "utf8").trim().split("\n") : []),
      /** What the button runs: root's copies of update.sh and update-runner.sh. */
      button: () => ({ "update.sh": read(join(box.runnerState, "update.sh")), "update-runner.sh": read(join(box.root, "sbin", "seira-update-runner")) }),
      due: () => read(join(box.deploy, ".update", "refresh")),
      lastRecord: () => read(join(box.deploy, ".update", "last")),
      leftovers: () => readdirSync(join(box.deploy, ".update")).filter((name) => name.endsWith(".new")),
    };
  }

  const notTaken = (box: ReturnType<typeof installer>) =>
    `The Update server button could not take them (see ${join(box.deploy, ".update", "update.log")}). To try again: cd ${box.deploy} && sudo ./update.sh`;

  /** As update-runner.sh --install when systemd fails once: both copies first, then systemd, then the runner's status. */
  function setupFailsOnce(box: ReturnType<typeof installer>) {
    const flag = "$SEIRA_SBIN_DIR.failed-once";
    const runner = `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(box.root, "runner-args")}"\n${box.places}`
      + `if [ ! -e "${flag}" ]; then : > "${flag}"; echo 'systemd did not switch on seira-update.path' >&2; exit 1; fi\n`
      + `printf 'layout=installer\\ndir=%s\\nset-up=yes\\n' "$4" > "$SEIRA_UPDATE_STATE_DIR/status/runner"\n`;
    writeFileSync(join(box.source, "deploy", "update-runner.sh"), runner);
    return { runner, status: join(box.runnerState, "status", "runner"), failed: notTaken(box) };
  }

  it("takes update.sh and update-runner.sh of the new version, and has the button take them too", () => {
    const box = installer({ button: true, root: true });
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(done.said.slice(-2)).toEqual([NOW, BUTTON]);
    for (const name of ["update.sh", "update-runner.sh"]) {
      expect(box.own(name), name).toBe(box.files[name]);
      expect((statSync(join(box.deploy, name)).mode & 0o777).toString(8), name).toBe("755");
    }
    expect(box.button()).toEqual(box.files);
    expect(box.installs()).toEqual([`--install --keep-settings --dir ${box.deploy} --no-restart`]);
    expect(box.leftovers()).toEqual([]);
    expect(box.due()).toBeNull();
  });

  it("replaces the two files without the button, and sets the button up when the folder has the files already", () => {
    const alone = installer();
    expect(alone.run().said.at(-1)).toBe(NOW);
    expect(alone.own("update-runner.sh")).toBe(alone.files["update-runner.sh"]);
    expect(alone.installs()).toEqual([]);
    expect(alone.due()).toBeNull();

    const agreed = installer({ current: true, button: true, root: true });
    mkdirSync(join(agreed.root, "sbin"));
    mkdirSync(agreed.runnerState, { recursive: true });
    writeFileSync(join(agreed.runnerState, "update.sh"), agreed.files["update.sh"]!);
    writeFileSync(join(agreed.root, "sbin", "seira-update-runner"), agreed.files["update-runner.sh"]!);
    const matched = agreed.run();
    expect(matched.status, matched.stdout + matched.stderr).toBe(0);
    expect(matched.said.at(-1)).toBe(BUTTON);
    expect(matched.said.some((line) => REFRESHED.test(line))).toBe(false);
    expect(agreed.installs()).toHaveLength(1);
    expect(agreed.due()).toBeNull();

    const behind = installer({ current: true, button: true, root: true });
    const done = behind.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said.at(-1)).toBe(BUTTON);
    expect(done.said).not.toContain(NOW);
    expect(behind.button()).toEqual(behind.files);
    expect(behind.due()).toBeNull();
  });

  it("keeps both files when the new version's cannot be downloaded or do not parse, and the update still counts", () => {
    for (const files of [{ update: null }, { runner: null }, { runner: "#!/bin/sh\nif then\n" }, { update: "#!/usr/bin/env bash\nfor x in\n" }]) {
      const box = installer({ ...files, button: true, root: true });
      const done = box.run();
      expect(done.status, JSON.stringify(files)).toBe(0);
      expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
      expect(done.said.at(-1), JSON.stringify(files)).toBe("update.sh and update-runner.sh stay as they were: those of 0.1.251 could not be downloaded whole. The next ./update.sh tries again.");
      expect(box.own("update.sh")).toBe(readFileSync(SCRIPT, "utf8"));
      expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
      expect(box.installs()).toEqual([]);
      expect(box.leftovers()).toEqual([]);
      expect(box.due()).toBe("0.1.251\n");
    }
  });

  it("when the button's setup fails after it placed both copies, says so, and a later run on the same version sets it up", () => {
    const box = installer({ button: true, root: true });
    const { runner, status, failed } = setupFailsOnce(box);
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said.slice(-2)).toEqual([NOW, failed]);
    expect(box.own("update.sh")).toBe(box.files["update.sh"]);
    expect(box.own("update-runner.sh")).toBe(runner);
    expect(box.button()).toEqual({ "update.sh": box.files["update.sh"], "update-runner.sh": runner });
    expect(readFileSync(status, "utf8")).not.toContain("set-up=yes");
    expect(readFileSync(join(box.deploy, ".update", "update.log"), "utf8")).toContain("systemd did not switch on seira-update.path");
    expect(box.due()).toBe("0.1.251\n");
    const [copy] = box.copies();
    const last = box.lastRecord();

    const again = box.run();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.said).toEqual([BUTTON, ...AGAIN]);
    expect(box.installs()).toHaveLength(2);
    expect(readFileSync(status, "utf8")).toBe(`layout=installer\ndir=${box.deploy}\nset-up=yes\n`);
    expect(box.due()).toBeNull();
    expect(box.copies()).toEqual([copy]);
    expect(box.lastRecord()).toBe(last);

    const third = box.run();
    expect(third.said).toEqual(AGAIN);
    expect(box.installs()).toHaveLength(2);
  });

  it("keeps the refresh due when the real runner cannot write its status, and a plain run writes it and keeps the data copy", () => {
    const real = readFileSync(RUNNER, "utf8");
    const box = installer({ runner: real, button: true, root: true });
    // The status of a runner from before the probe, which the app reads until --install writes the new one.
    const status = join(box.runnerState, "status", "runner");
    const before = `layout=installer\ndir=${box.deploy}\nheld=no\n`;
    writeFileSync(status, before);
    writeFileSync(join(box.runnerState, "trust"), `dir=${box.deploy}\n`);
    // Root's tools without root, and a rename of the runner's status that fails once, after both copies are in place.
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const once = join(box.root, "status-failed-once");
    const tools: Record<string, string> = {
      install: '#!/bin/sh\nargs=""\nwhile [ $# -gt 0 ]; do case "$1" in -o|-g) shift ;; *) args="$args $1" ;; esac; shift; done\n# shellcheck disable=SC2086\nexec /usr/bin/install $args\n',
      systemctl: "#!/bin/sh\nexit 0\n",
      mv: `#!/bin/sh\nfor last; do :; done\ncase "$last" in */status/runner) [ -e "${once}" ] || { : > "${once}"; exit 1; } ;; esac\nexec /bin/mv "$@"\n`,
    };
    for (const [name, text] of Object.entries(tools)) writeFileSync(join(box.root, "bin", name), text, { mode: 0o755 });
    const env = { SEIRA_SYSTEMD_DIR: systemd, SEIRA_UPDATE_POLICY: join(box.root, "policy.json") };

    const done = box.run([], { env });
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said.slice(-2)).toEqual([NOW, notTaken(box)]);
    expect(box.button()).toEqual(box.files);
    expect(readFileSync(status, "utf8")).toBe(before);
    expect(readFileSync(join(box.deploy, ".update", "update.log"), "utf8")).toContain(`Could not write ${status}.`);
    expect(box.due()).toBe("0.1.251\n");
    const [copy] = box.copies();
    expect(copy).toBeDefined();
    const last = box.lastRecord();

    const again = box.run([], { env });
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.said).toEqual([BUTTON, ...AGAIN]);
    expect(readFileSync(status, "utf8")).toBe(`layout=installer\ndir=${box.deploy}\nheld=no\nrelease=yes\nops=yes\nprobe=yes\ncleanup=yes\nclone=yes\n`);
    expect(box.due()).toBeNull();
    expect(box.copies()).toEqual([copy]);
    expect(box.lastRecord()).toBe(last);
  });

  it("sets the button up for the version that runs before it looks at the stable one, which may be older", () => {
    const box = installer({ button: true, root: true });
    const { runner, status, failed } = setupFailsOnce(box);
    writeFileSync(join(box.root, "stable.json"), stableRecord(OLD.version, OLD.refs[1]!));
    const chosen = box.run(["--version", "0.1.251"]);
    expect(chosen.status, chosen.stdout + chosen.stderr).toBe(0);
    expect(chosen.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(chosen.said.slice(-2)).toEqual([NOW, failed]);
    expect(box.due()).toBe("0.1.251\n");
    const [copy] = box.copies();
    const last = box.lastRecord();

    const plain = box.run();
    expect(plain.status, plain.stdout + plain.stderr).toBe(5);
    expect(plain.said.slice(0, 2)).toEqual([BUTTON, "Downloading 0.1.250…"]);
    expect(plain.said).toContain("This server runs 0.1.251, which is newer than 0.1.250. An older version may not read what a newer one wrote.");
    expect(box.button()).toEqual({ "update.sh": box.files["update.sh"], "update-runner.sh": runner });
    expect(readFileSync(status, "utf8")).toBe(`layout=installer\ndir=${box.deploy}\nset-up=yes\n`);
    expect(box.due()).toBeNull();
    expect(box.copies()).toEqual([copy]);
    expect(box.lastRecord()).toBe(last);
    expect(box.state().containers.seira.image).toBe(NEW.id);
  });

  it("finishes on the next run when it is stopped between the two files, without another copy of the data", () => {
    for (const signal of ["SIGKILL", "SIGINT"] as const) {
      const box = installer({ button: true, root: true });
      const chmod = join(box.root, "bin", "chmod");
      writeFileSync(chmod, `#!/bin/sh\ncase "$*" in *update-runner.sh.new*) kill -${signal.slice(3)} "$(cat "$PWD/.update/lock/pid")" ;; esac\nexec /bin/chmod "$@"\n`);
      chmodSync(chmod, 0o755);
      const stopped = box.run();
      if (signal === "SIGKILL") {
        expect(stopped.signal).toBe("SIGKILL");
      } else {
        expect(stopped.status, stopped.stdout + stopped.stderr).toBe(0);
        expect(stopped.said.slice(-2)).toEqual([
          "Interrupted.",
          "The server runs 0.1.251. The next ./update.sh gives this folder and the button the update.sh and update-runner.sh of 0.1.251.",
        ]);
        expect(box.leftovers()).toEqual([]);
      }
      expect(box.own("update.sh"), signal).toBe(box.files["update.sh"]);
      expect(box.own("update-runner.sh"), signal).toBe(readFileSync(RUNNER, "utf8"));
      expect(box.installs(), signal).toEqual([]);
      expect(box.due(), signal).toBe("0.1.251\n");
      rmSync(chmod);
      const [copy] = box.copies();
      const last = box.lastRecord();

      const again = box.run();
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(again.said, signal).toEqual([NOW, BUTTON, ...AGAIN]);
      expect(box.own("update-runner.sh")).toBe(box.files["update-runner.sh"]);
      expect(box.button()).toEqual(box.files);
      expect(box.due()).toBeNull();
      expect(box.copies()).toEqual([copy]);
      expect(box.lastRecord()).toBe(last);
    }
  });

  const UNREACHABLE = "update.sh and update-runner.sh stay as they were: those of 0.1.251 could not be downloaded whole. The next ./update.sh tries again.";
  const STILL_OLD = ["Downloading 0.1.250…", "This server already runs 0.1.250. Nothing to do."];

  /** An install whose refresh for 0.1.251 was killed between the two files, with the stable channel back on 0.1.250.
   * `away` takes the source's update-runner.sh away until `back`. `plain` runs ./update.sh, which must leave 0.1.250. */
  function stoppedBetween() {
    const box = installer({ button: true, root: true });
    const chmod = join(box.root, "bin", "chmod");
    writeFileSync(chmod, `#!/bin/sh\ncase "$*" in *update-runner.sh.new*) kill -KILL "$(cat "$PWD/.update/lock/pid")" ;; esac\nexec /bin/chmod "$@"\n`);
    chmodSync(chmod, 0o755);
    expect(box.run().signal).toBe("SIGKILL");
    rmSync(chmod);
    expect(box.own("update.sh")).toBe(box.files["update.sh"]);
    expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
    expect(box.due()).toBe("0.1.251\n");
    writeFileSync(join(box.root, "stable.json"), stableRecord(OLD.version, OLD.refs[1]!));
    const runner = join(box.source, "deploy", "update-runner.sh");
    return {
      box,
      away: () => renameSync(runner, `${runner}.away`),
      back: () => renameSync(`${runner}.away`, runner),
      plain: () => {
        const done = box.run();
        expect(done.status, done.stdout + done.stderr).toBe(0);
        expect(box.state().containers.seira.image).toBe(OLD.id);
        return done.said;
      },
      /** Both files and both of the button's copies are those of 0.1.251, and nothing is due. */
      agreed: (label: string) => {
        expect(box.own("update-runner.sh"), label).toBe(box.files["update-runner.sh"]);
        expect(box.button(), label).toEqual(box.files);
        expect(box.installs(), label).toHaveLength(1);
        expect(box.due(), label).toBeNull();
      },
    };
  }

  it("gives the folder and the button one pair again when a rollback follows a refresh stopped between the two files", () => {
    for (const reachable of [true, false]) {
      const { box, away, back, plain, agreed } = stoppedBetween();
      if (!reachable) away();

      const rolled = box.run(["--rollback", "--yes"]);
      expect(rolled.status, rolled.stdout + rolled.stderr).toBe(0);
      expect(box.state().containers.seira.image).toBe(OLD.id);
      if (reachable) {
        expect(rolled.said.slice(-3)).toEqual(["Your server runs 0.1.250 again, with its data as it was before the update.", NOW, BUTTON]);
      } else {
        expect(rolled.said.at(-1)).toBe(UNREACHABLE);
        expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
        expect(box.due()).toBe("0.1.251\n");
        back();
        expect(plain()).toEqual([NOW, BUTTON, ...STILL_OLD]);
      }
      agreed(String(reachable));
      expect(plain()).toEqual(STILL_OLD);
    }
  });

  it("keeps the newer release's refresh due through --allow-older, and finishes it while the older release runs", () => {
    const { box, away, back, plain, agreed } = stoppedBetween();
    away();
    const older = box.run(["--allow-older"]);
    expect(older.status, older.stdout + older.stderr).toBe(0);
    expect(older.said).toContain("Updated from 0.1.251 to 0.1.250.");
    expect(older.said.filter((line) => line === UNREACHABLE)).toHaveLength(1);
    expect(box.state().containers.seira.image).toBe(OLD.id);
    expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
    expect(box.due()).toBe("0.1.251\n");

    back();
    expect(plain()).toEqual([NOW, BUTTON, ...STILL_OLD]);
    agreed("after --allow-older");
    expect(plain()).toEqual(STILL_OLD);
  });

  /** The app's setup command for 0.1.250, run from a plain shell. The tag of 0.1.251 is the source; that of 0.1.250 has
   * scripts whose runner keeps the settings too, which only an earlier runner in the folder may take. */
  function appSetup(box: ReturnType<typeof installer>) {
    const tags = join(box.root, "releases");
    mkdirSync(join(tags, "v0.1.250", "deploy"), { recursive: true });
    writeFileSync(join(tags, "v0.1.250", "deploy", "update.sh"), "#!/bin/sh\n# 0.1.250\n");
    writeFileSync(join(tags, "v0.1.250", "deploy", "update-runner.sh"), `${box.files["update-runner.sh"]}# 0.1.250\n`);
    symlinkSync(box.source, join(tags, "v0.1.251"));
    const host = join(box.root, "host");
    mkdirSync(host);
    writeFileSync(join(host, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    writeFileSync(join(host, "curl"), `#!/bin/sh
for arg; do
  shift
  case "$arg" in https://raw.githubusercontent.com/seira-bot/seira/*) arg="file://${tags}/\${arg#https://raw.githubusercontent.com/seira-bot/seira/}" ;; esac
  set -- "$@" "$arg"
done
exec /usr/bin/curl "$@"
`, { mode: 0o755 });
    const shell = {
      PATH: `${host}:${join(box.root, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: box.root, FAKE_DOCKER_DIR: box.fake,
      SEIRA_UPDATE_STATE_DIR: box.runnerState, SEIRA_SBIN_DIR: join(box.root, "sbin"), SEIRA_SYSTEMD_DIR: join(box.root, "systemd"),
    };
    return () => {
      const result = spawnSync("sh", ["-c", dockerRunnerSetup(box.deploy, "installer", "0.1.250")], { encoding: "utf8", env: shell, timeout: 60_000 });
      expect(box.state().containers.seira.image).toBe(OLD.id);
      expect(readdirSync(box.deploy).filter((name) => name.endsWith(".new"))).toEqual([]);
      return { ...result, said: result.stdout.trim().split("\n") };
    };
  }
  const BY_APP = "--install --keep-settings";
  /** Puts a runner of an earlier release in the folder: it knows --keep-settings and records each run, as the current one. */
  const earlierRunner = (box: ReturnType<typeof installer>) => {
    const text = `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(box.root, "runner-args")}"\n${box.places}# earlier\n`;
    writeFileSync(join(box.deploy, "update-runner.sh"), text);
    chmodSync(join(box.deploy, "update-runner.sh"), 0o755);
    return text;
  };
  const UNFINISHED = "An earlier update did not finish, so nothing was changed. Run ./update.sh first: it finishes or undoes that update. Then run this again.";

  it("the app's setup command keeps the newer scripts after a move to an older release", () => {
    const box = installer({ button: true, root: true });
    const setup = appSetup(box);
    expect(box.run().said.slice(-2)).toEqual([NOW, BUTTON]);
    writeFileSync(join(box.root, "stable.json"), stableRecord(OLD.version, OLD.refs[1]!));
    const older = box.run(["--allow-older"]);
    expect(older.status, older.stdout + older.stderr).toBe(0);
    expect(older.said).toContain("Updated from 0.1.251 to 0.1.250.");
    expect(box.due()).toBeNull();

    const kept = setup();
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    for (const name of ["update.sh", "update-runner.sh"]) expect(box.own(name), name).toBe(box.files[name]);
    expect(box.button()).toEqual(box.files);
    expect(box.installs()).toEqual([`--install --keep-settings --dir ${box.deploy} --no-restart`, BY_APP]);

    // A record for a release older than the one that runs is left from before the server moved another way.
    writeFileSync(join(box.deploy, ".update", "refresh"), "0.1.249\n");
    const stale = setup();
    expect(stale.status, stale.stdout + stale.stderr).toBe(0);
    for (const name of ["update.sh", "update-runner.sh"]) expect(box.own(name), name).toBe(box.files[name]);
    expect(box.button()).toEqual(box.files);
    expect(box.installs()).toHaveLength(3);
    expect(box.due()).toBeNull();
  });

  it("the app's setup command finishes a refresh left due through a move to an older release, and sets up no mixed pair", () => {
    const { box, away, back } = stoppedBetween();
    const setup = appSetup(box);
    away();
    expect(box.run(["--allow-older"]).status).toBe(0);
    expect(box.due()).toBe("0.1.251\n");

    const unreachable = setup();
    expect(unreachable.status).toBe(4);
    expect(unreachable.said).toEqual([UNREACHABLE]);
    expect(box.own("update.sh")).toBe(box.files["update.sh"]);
    expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
    expect(box.button()).toEqual({ "update.sh": null, "update-runner.sh": null });
    expect(box.installs()).toEqual([]);
    expect(box.due()).toBe("0.1.251\n");

    back();
    const done = setup();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said.slice(0, 2)).toEqual([NOW, BUTTON]);
    for (const name of ["update.sh", "update-runner.sh"]) expect(box.own(name), name).toBe(box.files[name]);
    expect(box.button()).toEqual(box.files);
    expect(box.installs()).toEqual([`--install --keep-settings --dir ${box.deploy} --no-restart`, BY_APP]);
    expect(box.due()).toBeNull();
  });

  it("the app's setup command sets up no mixed pair when only update.sh is stopped between the two files", () => {
    const box = installer({ button: true, root: true });
    const setup = appSetup(box);
    const earlier = earlierRunner(box);
    mkdirSync(join(box.root, "sbin"), { recursive: true });
    copyFileSync(join(box.deploy, "update.sh"), join(box.runnerState, "update.sh"));
    writeFileSync(join(box.root, "sbin", "seira-update-runner"), earlier);
    const before = box.button();
    mkdirSync(join(box.deploy, ".update"), { mode: 0o700 });
    writeFileSync(join(box.deploy, ".update", "refresh"), "0.1.251\n");
    const chmod = join(box.root, "bin", "chmod");
    writeFileSync(chmod, `#!/bin/sh\ncase "$*" in *update-runner.sh.new*) kill -TERM "$(cat "$PWD/.update/lock/pid")" ;; esac\nexec /bin/chmod "$@"\n`, { mode: 0o755 });

    const stopped = setup();
    expect(stopped.status, stopped.stdout + stopped.stderr).toBe(130);
    expect(stopped.said.slice(-2)).toEqual([
      "Interrupted.",
      "The server runs 0.1.250. The next ./update.sh gives this folder and the button the update.sh and update-runner.sh of 0.1.251.",
    ]);
    expect(box.own("update.sh")).toBe(box.files["update.sh"]);
    expect(box.own("update-runner.sh")).toBe(earlier);
    expect(box.button()).toEqual(before);
    expect(box.installs()).toEqual([]);
    expect(box.due()).toBe("0.1.251\n");
    expect(box.leftovers()).toEqual([]);

    rmSync(chmod);
    const done = setup();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said.slice(0, 2)).toEqual([NOW, BUTTON]);
    for (const name of ["update.sh", "update-runner.sh"]) expect(box.own(name), name).toBe(box.files[name]);
    expect(box.button()).toEqual(box.files);
    expect(box.installs()).toEqual([`--install --keep-settings --dir ${box.deploy} --no-restart`, BY_APP]);
    expect(box.due()).toBeNull();
  });

  it("the app's setup command leaves an update stopped while it copied the data to ./update.sh, with or without a refresh due", () => {
    const box = installer({ button: true, root: true, state: { signalOn: { match: "tar --no-recursion ", signal: "SIGKILL" } } });
    const setup = appSetup(box);
    expect(box.run().signal).toBe("SIGKILL");
    const earlier = earlierRunner(box);
    const journal = readFileSync(join(box.deploy, ".update", "journal"), "utf8");
    const copies = box.copies();
    expect(copies).toHaveLength(1);
    const containers = box.state().containers;

    for (const due of [null, "0.1.251\n"]) {
      if (due) writeFileSync(join(box.deploy, ".update", "refresh"), due);
      const refused = setup();
      expect(refused.status, refused.stdout + refused.stderr).toBe(4);
      expect(refused.said, String(due)).toEqual([UNFINISHED]);
      expect(readFileSync(join(box.deploy, ".update", "journal"), "utf8")).toBe(journal);
      expect(box.copies()).toEqual(copies);
      expect(box.state().containers).toEqual(containers);
      expect(box.own("update.sh")).toBe(readFileSync(SCRIPT, "utf8"));
      expect(box.own("update-runner.sh")).toBe(earlier);
      expect(box.button()).toEqual({ "update.sh": null, "update-runner.sh": null });
      expect(box.installs()).toEqual([]);
      expect(box.due()).toBe(due);
      expect(existsSync(join(box.deploy, ".update", "lock"))).toBe(false);
    }

    const next = box.run();
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.said[0]).toBe("The update stopped while it copied the data aside. Nothing was changed, and the server was started again.");
    expect(next.said).toContain("Updated from 0.1.250 to 0.1.251.");
    expect(box.journal()).toBe(false);
    for (const name of ["update.sh", "update-runner.sh"]) expect(box.own(name), name).toBe(box.files[name]);
    expect(box.button()).toEqual(box.files);
    expect(box.due()).toBeNull();
  });

  it("takes the new version's files when it keeps an update that was killed after the new version had started", () => {
    const box = installer({ button: true, root: true, state: { signalOn: { match: "/api/health\"", signal: "SIGKILL" } } });
    expect(box.run().signal).toBe("SIGKILL");
    expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
    const next = box.run();
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.said.slice(0, 2)).toEqual(["The last update was interrupted after the new version had started, and it is healthy.", "Updated from 0.1.250 to 0.1.251."]);
    expect(next.said.slice(-2)).toEqual(AGAIN);
    expect(next.said).toEqual(expect.arrayContaining([NOW, BUTTON]));
    expect(next.said.indexOf(BUTTON)).toBe(next.said.indexOf(NOW) + 1);
    expect(next.said.indexOf(BUTTON)).toBeLessThan(next.said.indexOf(AGAIN[0]!));
    expect(box.button()).toEqual(box.files);
    expect(box.installs()).toHaveLength(1);
    expect(box.due()).toBeNull();
  });

  it("saves a confirmed recovery point after an interruption before the wait phase", () => {
    const box = installer({ button: true, root: true, state: { signalOn: { match: "/api/health\"", signal: "SIGKILL" } } });
    expect(box.run().signal).toBe("SIGKILL");
    const journal = join(box.deploy, ".update", "journal");
    const record = readFileSync(journal, "utf8");
    expect(record).toContain("phase=wait\n");
    writeFileSync(journal, record.replace("phase=wait\n", "phase=swap\n"));
    const next = box.run();
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(box.lastRecord()).toBe(record);
    expect(box.button()).toEqual(box.files);
  });

  it("does not install scripts from an unresponsive version when the owner says keep", () => {
    const box = installer({ button: true, root: true, state: {
      images: [OLD, { ...NEW, behaviour: "silent" }],
      signalOn: { match: "/api/health\"", signal: "SIGKILL" },
    } });
    expect(box.run().signal).toBe("SIGKILL");
    const kept = box.run([], { input: "keep\n", env: { SEIRA_UPDATE_WAIT_S: "2" } });
    expect(kept.status, kept.stdout + kept.stderr).toBe(0);
    expect(kept.stdout).toContain("Left as it is.");
    expect(box.journal()).toBe(false);
    expect(box.lastRecord()).toContain("backup=" + box.copies()[0] + "\n");
    expect(box.installs()).toEqual([]);
    expect(box.due()).toBeNull();
    expect(box.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
  });

  it("keeps the button's settings and its trust in the folder's owner when it sets the button up from a shell without them", () => {
    const box = installer({ runner: readFileSync(RUNNER, "utf8"), button: true, root: true });
    chmodSync(box.deploy, 0o755);
    // Root's tools for the real --install, where the folder's owner cannot run Docker and was trusted at the install.
    const bin = join(box.root, "bin");
    writeFileSync(join(bin, "id"), '#!/bin/sh\ncase "$1" in -u) echo 0 ;; -nG) echo staff ;; *) exec /usr/bin/id "$@" ;; esac\n');
    writeFileSync(join(bin, "install"), '#!/bin/sh\nargs=""\nwhile [ $# -gt 0 ]; do case "$1" in -o|-g) shift ;; *) args="$args $1" ;; esac; shift; done\nexec /usr/bin/install $args\n');
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 0\n");
    for (const name of ["id", "install", "systemctl"]) chmodSync(join(bin, name), 0o755);
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    const saved = `Environment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_STABLE_URL=https://feed.example.test/stable.json SEIRA_RUNNER_GAP_S=600\n`;
    writeFileSync(join(systemd, "seira-update.service"), `[Service]\nType=oneshot\n${saved}`);
    const trust = join(box.runnerState, "trust");
    writeFileSync(trust, `dir=${box.deploy}\n`);
    // The new trust cannot replace the old one, so this setup stops at its end.
    writeFileSync(join(bin, "mv"), '#!/bin/sh\nfor last; do :; done\ncase "$last" in */trust) exit 1 ;; esac\nexec /bin/mv "$@"\n');
    chmodSync(join(bin, "mv"), 0o755);
    const env = { SEIRA_SYSTEMD_DIR: systemd };

    const stopped = box.run([], { env });
    expect(stopped.status, stopped.stdout + stopped.stderr).toBe(0);
    expect(stopped.said.slice(-2)).toEqual([NOW, notTaken(box)]);
    expect(readFileSync(trust, "utf8")).toBe(`dir=${box.deploy}\n`);
    expect(box.due()).toBe("0.1.251\n");
    rmSync(join(bin, "mv"));

    const done = box.run([], { env });
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said).toEqual([BUTTON, ...AGAIN]);
    expect(readFileSync(join(systemd, "seira-update.service"), "utf8")).toContain(saved);
    expect(readFileSync(trust, "utf8")).toBe(`dir=${box.deploy}\n`);
    expect(box.button()).toEqual(box.files);
    expect(box.due()).toBeNull();
  });

  it("takes the two files from the copy of the repository saved for the button when the shell names none", () => {
    const box = installer({ button: true, root: true });
    const { failed } = setupFailsOnce(box);
    const systemd = join(box.root, "systemd");
    mkdirSync(systemd);
    writeFileSync(join(systemd, "seira-update.service"), `[Service]\nType=oneshot\nEnvironment=HOME=/root SEIRA_INSTALL_DIR=${box.deploy} SEIRA_UPDATE_SOURCE=file://${box.source}\n`);
    // Nothing but the saved copy answers here.
    writeFileSync(join(box.root, "bin", "curl"), '#!/bin/sh\ncase "$*" in *file://*) exec /usr/bin/curl "$@" ;; esac\nexit 6\n');
    chmodSync(join(box.root, "bin", "curl"), 0o755);
    const env = { SEIRA_SYSTEMD_DIR: systemd };
    const first = box.run([], { env });
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.said.slice(-2)).toEqual([NOW, failed]);

    const retry = box.run([], { env, unset: ["SEIRA_UPDATE_SOURCE"] });
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(retry.said).toEqual([BUTTON, ...AGAIN]);
    expect(box.installs()).toHaveLength(2);
    expect(box.due()).toBeNull();
  });

  it("keeps the newer update.sh and update-runner.sh, and the button's copies, when the new version's runner is older", () => {
    for (const button of [true, false]) {
      const box = installer({ button, root: true });
      writeFileSync(join(box.source, "deploy", "update-runner.sh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${join(box.root, "runner-args")}"\necho "Unknown option: $2" >&2\nexit 1\n`);
      const working = { "update.sh": readFileSync(SCRIPT, "utf8"), "update-runner.sh": readFileSync(RUNNER, "utf8") };
      if (button) {
        mkdirSync(join(box.root, "sbin"));
        mkdirSync(box.runnerState, { recursive: true });
        writeFileSync(join(box.runnerState, "update.sh"), working["update.sh"]);
        writeFileSync(join(box.root, "sbin", "seira-update-runner"), working["update-runner.sh"]);
      }
      const done = box.run();
      expect(done.status, done.stdout + done.stderr).toBe(0);
      expect(done.said).toContain("Updated from 0.1.250 to 0.1.251.");
      expect(done.said.at(-1), String(button)).toBe("update.sh and update-runner.sh stay as they are, because they are newer than those of 0.1.251.");
      expect(box.own("update.sh")).toBe(working["update.sh"]);
      expect(box.own("update-runner.sh")).toBe(working["update-runner.sh"]);
      if (button) expect(box.button()).toEqual(working);
      expect(box.installs()).toEqual([]);
      expect(box.leftovers()).toEqual([]);
      expect(box.due()).toBeNull();
    }
  });

  it("keeps the journal, and with it the way back, until it can mark the update as done", () => {
    for (const how of ["write", "rename"] as const) {
      const box = installer({ button: true, root: true });
      const blocker = how === "write" ? join(box.deploy, ".update", "refresh.tmp") : join(box.root, "bin", "mv");
      if (how === "write") {
        mkdirSync(blocker, { recursive: true });
      } else {
        writeFileSync(blocker, '#!/bin/sh\ncase "$*" in *refresh.tmp*) exit 1 ;; esac\nexec /bin/mv "$@"\n');
        chmodSync(blocker, 0o755);
      }
      const done = box.run();
      expect(done.status, done.stdout + done.stderr).toBe(0);
      const [copy] = box.copies();
      expect(done.said.slice(-2), how).toEqual([
        `0.1.251 runs and is healthy, but ${join(box.deploy, ".update")} could not be written, so the update is not marked as done. Is the disk full?`,
        `The next ./update.sh marks it as done. Until then, ./update.sh --rollback can still put back the data from the Docker volume ${copy}.`,
      ]);
      expect(done.said).not.toContain("Updated from 0.1.250 to 0.1.251.");
      expect(box.journal(), how).toBe(true);
      expect(box.lastRecord(), how).toBeNull();
      expect(box.due(), how).toBeNull();
      expect(box.installs(), how).toEqual([]);
      expect(box.state().containers.seira.image).toBe(NEW.id);
      rmSync(blocker, { recursive: true });

      if (how === "write") {
        const next = box.run();
        expect(next.status, next.stdout + next.stderr).toBe(0);
        expect(next.said.slice(0, 2)).toEqual(["The last update was interrupted after the new version had started, and it is healthy.", "Updated from 0.1.250 to 0.1.251."]);
        expect(next.said).toEqual(expect.arrayContaining([NOW, BUTTON]));
        expect(next.said.slice(-2)).toEqual(AGAIN);
        expect(box.journal()).toBe(false);
        expect(box.lastRecord()).toContain(`backup=${copy}\n`);
        expect(box.copies()).toEqual([copy]);
        expect(box.button()).toEqual(box.files);
        expect(box.due()).toBeNull();
      } else {
        const back = box.run(["--rollback", "--yes"]);
        expect(back.status, back.stdout + back.stderr).toBe(0);
        expect(back.said.at(-1)).toBe("Your server runs 0.1.250 again, with its data as it was before the update.");
        expect(box.state().containers.seira.image).toBe(OLD.id);
        expect(box.journal()).toBe(false);
      }
    }
  });

  it("keeps the journal and defers the script refresh if the last record cannot replace its target", () => {
    const box = installer({ button: true, root: true });
    const blocker = join(box.root, "bin", "mv");
    writeFileSync(blocker, '#!/bin/sh\ncase "$*" in */.update/last) exit 1 ;; esac\nexec /bin/mv "$@"\n');
    chmodSync(blocker, 0o755);
    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(box.journal()).toBe(true);
    expect(box.lastRecord()).toBeNull();
    expect(box.due()).toBe(`${NEW.version}\n`);
    expect(box.installs()).toEqual([]);
    expect(box.state().containers.seira.image).toBe(NEW.id);
    rmSync(blocker);
    const retry = box.run();
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(box.journal()).toBe(false);
    expect(box.lastRecord()).toContain(`backup=${box.copies()[0]}\n`);
    expect(box.button()).toEqual(box.files);
    expect(box.due()).toBeNull();
  });

  it("keeps a refresh left due when the record of a later update cannot replace it, so a rollback leaves it for the next run", () => {
    const box = installer({ button: true, root: true });
    mkdirSync(join(box.deploy, ".update"), { mode: 0o700 });
    writeFileSync(join(box.deploy, ".update", "refresh"), "0.1.250\n");
    const runner = join(box.source, "deploy", "update-runner.sh");
    renameSync(runner, `${runner}.away`);
    const mv = join(box.root, "bin", "mv");
    writeFileSync(mv, '#!/bin/sh\ncase "$*" in *refresh.tmp*) exit 1 ;; esac\nexec /bin/mv "$@"\n');
    chmodSync(mv, 0o755);
    const unreachable = "update.sh and update-runner.sh stay as they were: those of 0.1.250 could not be downloaded whole. The next ./update.sh tries again.";

    const done = box.run();
    expect(done.status, done.stdout + done.stderr).toBe(0);
    expect(done.said[0]).toBe(unreachable);
    expect(done.said.at(-1)).toMatch(/^The next \.\/update\.sh marks it as done\./);
    expect(box.journal()).toBe(true);
    expect(box.due()).toBe("0.1.250\n");
    rmSync(mv);

    const rolled = box.run(["--rollback", "--yes"]);
    expect(rolled.status, rolled.stdout + rolled.stderr).toBe(0);
    expect(rolled.said.slice(-2)).toEqual(["Your server runs 0.1.250 again, with its data as it was before the update.", unreachable]);
    expect(box.state().containers.seira.image).toBe(OLD.id);
    expect(box.journal()).toBe(false);
    expect(box.due()).toBe("0.1.250\n");

    renameSync(`${runner}.away`, runner);
    writeFileSync(join(box.root, "stable.json"), stableRecord(OLD.version, OLD.refs[1]!));
    const retry = box.run();
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(retry.said).toEqual(["update.sh and update-runner.sh are now those of 0.1.250.", BUTTON, ...STILL_OLD]);
    for (const name of ["update.sh", "update-runner.sh"]) expect(box.own(name), name).toBe(box.files[name]);
    expect(box.button()).toEqual(box.files);
    expect(box.due()).toBeNull();
  });

  it("leaves both files alone in a checkout, after a move to an older version, and where the button is but this is not root", () => {
    const checkout = install();
    writeFileSync(join(checkout.source, "deploy", "update-runner.sh"), "#!/bin/sh\nexit 0\n");
    const updated = checkout.run();
    expect(updated.status, updated.stdout + updated.stderr).toBe(0);
    expect(updated.said.some((line) => REFRESHED.test(line))).toBe(false);
    expect(readFileSync(join(checkout.deploy, "update-runner.sh"), "utf8")).toBe(readFileSync(RUNNER, "utf8"));
    expect(existsSync(join(checkout.deploy, ".update", "refresh"))).toBe(false);

    const older = installer({ button: true, root: true });
    older.setState({ images: [{ ...OLD, version: "0.1.252" }, NEW] });
    const back = older.run(["--allow-older"]);
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(back.said).toContain("Updated from 0.1.252 to 0.1.251.");
    expect(back.said.some((line) => REFRESHED.test(line))).toBe(false);
    expect(older.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
    expect(older.installs()).toEqual([]);
    expect(older.due()).toBeNull();

    const notRoot = installer({ button: true, root: false });
    const plain = notRoot.run();
    expect(plain.status, plain.stdout + plain.stderr).toBe(0);
    expect(plain.said.some((line) => REFRESHED.test(line))).toBe(false);
    expect(notRoot.own("update-runner.sh")).toBe(readFileSync(RUNNER, "utf8"));
  });
});
