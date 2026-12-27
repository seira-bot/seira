#!/usr/bin/env node
// A stand-in for the `docker` CLI that deploy/update.sh drives: one Compose project (seira and caddy) whose state is a
// JSON file, and whose volumes are real folders, so a copy or a restore moves real files. FAKE_DOCKER_DIR holds it all.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_DOCKER_DIR;
const stateFile = join(dir, "state.json");
const state = JSON.parse(readFileSync(stateFile, "utf8"));
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 1));
const args = process.argv.slice(2);
const line = args.join(" ");
appendFileSync(join(dir, "calls.log"), `${line.replaceAll("\n", " ")}\n`);

const out = (text) => process.stdout.write(`${text}\n`);
const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  save();
  process.exit(code);
};
const volume = (name) => join(dir, "volumes", name.replaceAll("/", "_"));
/** An image by any name it has: its id, a tag, or a digest reference. */
const image = (ref) => state.images.find((candidate) => candidate.local && (candidate.id === ref || candidate.refs.includes(ref)));
const envFile = () => (existsSync(join(process.cwd(), ".env")) ? readFileSync(join(process.cwd(), ".env"), "utf8") : "");
const pinned = () => process.env.SEIRA_IMAGE ?? /^SEIRA_IMAGE=(.*)$/m.exec(envFile())?.[1] ?? null;
const composeImage = () => (state.composeReadsPin && pinned()) || state.defaultImage;

/** `{step: "compose up", signal: "SIGKILL"}`: the update script is signalled as this call starts, once. `match`, a
 * regular expression, instead picks the call by any part of it. */
const trip = state.signalOn;
if (trip && (trip.match ? new RegExp(trip.match).test(line) : line.startsWith(trip.step))) {
  delete state.signalOn;
  save();
  process.kill(Number(readFileSync(join(process.cwd(), ".update", "lock", "pid"), "utf8")), trip.signal);
  if (trip.signal === "SIGKILL") process.exit(137);
}

function composeUp() {
  const wanted = image(composeImage());
  if (!wanted) fail(`pull access denied for ${composeImage()}`);
  if (state.failUp === wanted.id) fail("Error response from daemon: driver failed programming external connectivity");
  // `repairable`: it crashes until its doctor has repaired the data (`doctor --data --fix`, below).
  const crashes = wanted.behaviour === "crashes" || (wanted.behaviour === "repairable" && !state.repaired);
  state.containers.seira = { id: `seira-${++state.serial}`, image: wanted.id, status: crashes ? "restarting" : "running", restarts: crashes ? 5 : 0, started: `start-${state.serial}` };
  state.containers.caddy = { id: `caddy-${state.serial}`, status: wanted.behaviour === "no-caddy" ? "exited" : "running" };
  // A server that starts writes to its data, as a new version's migrations do.
  if (!crashes) appendFileSync(join(volume(state.dataVolume), "started-by.txt"), `${wanted.version}\n`);
}

function compose(rest) {
  const [verb, ...more] = rest;
  const seira = state.containers.seira;
  if (verb === "version") return out("Docker Compose version v2.40.0");
  if (verb === "config") return out(`services:\n  seira:\n    image: ${composeImage()}`);
  if (verb === "ps" && more.includes("-aq")) return seira ? out(seira.id) : undefined;
  if (verb === "ps") return Object.entries(state.containers).filter(([, container]) => container?.status === "running").forEach(([name]) => out(name));
  if (verb === "stop") {
    if (state.failStop) fail("Error response from daemon: cannot stop container: permission denied");
    for (const container of Object.values(state.containers)) if (container) Object.assign(container, { status: "exited" });
    return;
  }
  if (verb === "up") return composeUp();
  if (verb === "logs") return out(image(seira?.image)?.lastWords ?? "");
  if (more.includes("doctor") && more.includes("--fix")) return doctor(verb, seira);
  if (verb === "exec") {
    // As the real one does: `docker compose exec` forwards its standard input to the container, so it takes whatever is
    // waiting there, an answer meant for update.sh's question included.
    try { readFileSync(0); } catch { /* no standard input */ }
    const serving = image(seira?.image);
    if (seira?.status !== "running" || !serving) fail("service seira is not running");
    // `doctor: false`: a hardened version, where doctor without a session is refused whatever its engines.
    const [, command] = more.filter((arg) => arg !== "-T");
    if (command === "seira") return serving.engine && serving.doctor !== false ? out("ready") : fail("no engine is available", 5);
    if (serving.behaviour === "silent") fail("", 7);
    // A version with the count (`counts`) answers how many engines can start a bot; an older one has no such route.
    if (line.includes("/api/health/engines")) return serving.counts ? out(JSON.stringify({ app: "seira", engines: serving.engine ? 1 : 0 })) : fail("", 22);
    if (line.includes("/api/health")) return out(JSON.stringify({ app: serving.app ?? "seira" }));
    if (line.includes("/environment")) return out(JSON.stringify({ environmentId: "e", version: serving.serves ?? serving.version }));
  }
  fail(`fake docker: unknown compose command: ${line}`, 64);
}

/** `seira doctor --data --fix --json`, run by `compose exec` in the running server or by `compose run` with it
 * stopped. `doctor`: what the image's doctor finds, "repairs" (and then the next start works) or "nothing"; an image
 * without one answers as a version before the doctor: a usage error. */
function doctor(verb, seira) {
  const serving = image(verb === "exec" ? seira?.image : composeImage());
  if (verb === "exec" && seira?.status !== "running") fail("service seira is not running");
  if (verb === "run" && seira?.status === "running") fail("fake docker: the doctor's one-off container beside a running server", 64);
  state.doctorRuns = [...(state.doctorRuns ?? []), verb];
  if (serving?.doctor === "repairs") {
    state.repaired = true;
    return out(JSON.stringify({ ok: true, counts: { checked: 9, problems: 0, fixed: 2, blocking: 0 } }, null, 2));
  }
  if (serving?.doctor === "nothing") {
    out(JSON.stringify({ ok: false, counts: { checked: 9, problems: 1, fixed: 0, blocking: 0 } }, null, 2));
    save();
    process.exit(8);
  }
  fail("seira doctor: unknown option '--data'", 2);
}

function inspect(format, target) {
  const seira = state.containers.seira;
  if (!seira || seira.id !== target) fail(`No such object: ${target}`);
  if (format === "{{.Image}}") return out(seira.image);
  if (format === "{{.State.Running}}") return out(String(seira.status === "running"));
  if (format === "{{.State.Status}} {{.RestartCount}} {{.Image}}") return out(`${seira.status} ${seira.restarts} ${seira.image}`);
  // Where /data is on the host: the volume's folder here (update-runner.sh reads its owner).
  if (format.includes(".Mounts") && !format.includes(".Name")) return out(volume(state.dataVolume));
  if (format.includes(".Mounts")) return out(state.dataVolume);
  // A container's id and when it started: both stay the same across a run that stopped nothing.
  if (format === "{{.Id}} {{.State.StartedAt}}") return out(`${seira.id} ${seira.started ?? "start-0"}`);
  if (format.includes("com.docker.compose.project")) return out("deploy");
  fail(`fake docker: unknown inspect format: ${format}`, 64);
}

function imageInspect(format, ref) {
  const found = image(ref);
  if (!found) fail(`No such image: ${ref}`);
  if (format === "{{.Id}}") return out(found.id);
  if (format.includes(".RepoDigests")) return found.refs.filter((name) => name.includes("@sha256:")).forEach((name) => out(name));
  // `label`: what the image says it is, when that is not its version (a build of main says the branch).
  if (format.includes("image.version")) return out(found.label ?? (found.version ? `v${found.version}` : ""));
  fail(`fake docker: unknown image format: ${format}`, 64);
}

/** `run … -v a:/from:ro -v b:/to --entrypoint <cmd> <image> <args>`: the command really runs, on the volumes' folders. */
function run(rest) {
  const mounts = {};
  rest.forEach((arg, at) => {
    if (arg !== "-v") return;
    const [source, target] = rest[at + 1].split(":");
    mounts[target] = volume(source);
  });
  const entry = rest[rest.indexOf("--entrypoint") + 1];
  const tail = rest.slice(rest.indexOf("--entrypoint") + 3);
  const script = entry === "bash" ? tail.at(-1) : "";
  const copying = script.includes("tar --no-recursion");
  if (state.blockJournal && copying) mkdirSync(join(process.cwd(), ".update", "journal.tmp"));
  if (state.failCopy && copying) fail("tar: error writing '/to/messages.db': No space left on device");
  // A restore that fails while it copies into its own folder, before the data is touched (a full disk, a killed helper).
  if (state.failRestore && script.includes(".seira-restore")) fail("cp: cannot create regular file '/to/.seira-restore/messages.db': No space left on device");
  if (state.failCompare && script.includes("clone-move.json")) fail("cannot start the helper", 125);
  if (Object.values(mounts).some((folder) => !folder.startsWith(join(dir, "volumes")))) fail("fake docker: a mount outside the fixture", 64);
  const inFolders = (text) => text.replace(/\/(from|to)(?=[/\s.]|$)/g, (_, name) => mounts[`/${name}`] ?? join(dir, "volumes", "unmounted"));
  // Every /from and /to must become a fixture folder: a script that names one any other way would reach the real disk.
  if (tail.map(inFolders).some((arg) => /(^|[^\w.-])\/(from|to)\b/.test(arg))) fail("fake docker: a container path the fixture cannot map", 64);
  const df = (path, free) => `Filesystem 1024-blocks Used Available Capacity Mounted on\nfs 1 1 ${free} 10% ${path}`;
  if (script.endsWith("backup_kb && df -Pk /to")) {
    if (state.failMeasure) fail("cannot read free space");
    if (state.blockBackupJournal) mkdirSync(join(process.cwd(), ".update", "journal.tmp"));
    let kb = state.dataKb;
    if (kb === undefined && process.platform === "linux") {
      const measured = spawnSync(entry, tail.map(inFolders), { encoding: "utf8" });
      if (measured.status !== 0) fail(measured.stderr);
      kb = measured.stdout.split("\n")[0];
    }
    return out(`${kb ?? 1024}\t/from\n${df("/to", state.freeKb ?? 50_000_000)}`);
  }
  if (script === "du -sk /from && stat -c %d /from /to") {
    const source = rest.find((arg) => arg.endsWith(":/from:ro"))?.split(":")[0];
    const copy = state.volumeInfo?.[source];
    if (!copy) fail("unknown backup volume");
    return out(`${copy.sizeKb}\t/from\n${copy.device ?? 1}\n1`);
  }
  if (script === "df -Pk /from && stat -c %d /from /to") {
    return out(`${df("/from", state.dataFreeKb ?? state.freeKb)}\n${state.dataDevice ?? 1}\n1`);
  }
  if (/^(du|df) /.test(script)) fail(`fake docker: unknown disk measurement: ${script}`, 64);
  const done = spawnSync(entry, tail.map(inFolders), { stdio: "inherit" });
  if (done.status !== 0) fail(`helper exited ${done.status}`, done.status ?? 1);
  // `corruptCopy`: the copy lands, and then a file in it is not what was copied (a bad disk, a copy cut short).
  if (state.corruptCopy && copying) {
    delete state.corruptCopy;
    appendFileSync(join(mounts["/to"], "started-by.txt"), "garbled\n");
  }
}

/** `ps -aq --filter label=…`: the containers, keyed by their Compose service, whose labels match every filter. */
function ps(rest) {
  const mounted = rest.find((arg, at) => rest[at - 1] === "--filter" && arg.startsWith("volume="));
  if (mounted) {
    const name = mounted.slice("volume=".length);
    if (name === state.dataVolume) return out(state.containers.seira.id);
    return state.volumeInfo?.[name]?.inUse ? out("other-container") : undefined;
  }
  const labels = rest.flatMap((arg, at) => (rest[at - 1] === "--filter" && arg.startsWith("label=") ? [arg.slice("label=".length)] : []));
  const here = realpathSync(process.cwd());
  const matches = (service) => labels.every((label) => {
    const [key, value] = [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)];
    if (key === "com.docker.compose.service") return value === service;
    if (key === "com.docker.compose.project.working_dir") return existsSync(value) && realpathSync(value) === here;
    if (key === "com.docker.compose.project") return value === (state.project ?? "deploy");
    return false;
  });
  for (const [service, container] of Object.entries(state.containers)) if (container && matches(service)) out(container.id);
}

function main() {
  const [verb, ...rest] = args;
  if (verb === "compose") return compose(rest);
  if (verb === "ps") return ps(rest);
  if (verb === "inspect") return inspect(rest[1], rest[2]);
  if (verb === "image" && rest[0] === "inspect") return imageInspect(rest[2], rest[3]);
  if (verb === "pull") {
    const ref = rest.at(-1);
    const found = state.images.find((candidate) => candidate.refs.includes(ref));
    if (!found || state.failPull) fail(`Error response from daemon: manifest for ${ref} not found`);
    found.local = true;
    return;
  }
  if (verb === "tag") return void image(rest[0])?.refs.push(rest[1]);
  if (verb === "run") return run(rest);
  if (verb === "volume") {
    const name = rest.at(-1);
    const info = state.volumeInfo?.[name];
    state.volumeLabels ??= {};
    if (rest[0] === "rm") {
      if (info?.inUse || info?.failRemove) fail(`cannot remove volume: ${name}`);
      if (info) {
        state.freeKb += info.reclaimedKb ?? info.sizeKb;
        delete state.volumeInfo[name];
      }
      delete state.volumeLabels[name];
      return rmSync(volume(name), { recursive: true, force: true });
    }
    if (rest[0] === "create") {
      if (state.failVolumeCreate) fail("cannot create volume");
      if (state.reuseVolume) {
        state.volumeLabels[name] = ["purpose=other"];
        mkdirSync(volume(name), { recursive: true });
      }
      if (existsSync(volume(name))) return out(name);
      state.volumeLabels[name] = rest.flatMap((arg, at) => (rest[at - 1] === "--label" ? [arg] : []));
      return mkdirSync(volume(name), { recursive: true });
    }
    if (rest[0] === "inspect") {
      if (!existsSync(volume(name))) fail(`no such volume: ${name}`);
      if (rest[1] !== "-f") return out(name);
      const labels = (state.volumeLabels[name] ?? []).map((label) => [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)]);
      const fields = new Map(labels);
      const get = (key) => fields.get(`com.seira.${key}`) ?? "";
      if (state.failVolumeInspect) fail("cannot read volume metadata");
      if (!rest[2].includes(".Driver")) return out(get("copy"));
      return out([info?.driver ?? "local", info?.options ?? 0, info?.created, ...["image", "copy", "role", "by", "project", "data"].map(get)].join("|"));
    }
    if (rest[0] === "ls") {
      const wanted = rest.flatMap((arg, at) => (rest[at - 1] === "--filter" && arg.startsWith("label=") ? [arg.slice("label=".length)] : []));
      return Object.entries(state.volumeLabels).filter(([, labels]) => wanted.every((label) => labels.includes(label))).forEach(([found]) => out(found));
    }
  }
  fail(`fake docker: unknown command: ${line}`, 64);
}

main();
save();
