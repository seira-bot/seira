// Does a pull request need the heavy CI jobs (build and the vitest shards)?
// Only a change to files that no source file reads can skip them: documentation
// and pictures. `checks` always runs, and it holds the tests that read the docs
// (scripts/testing/verification-docs.test.ts). Any other file, any file a source
// file names, and any doubt give "heavy". docs/ci.md describes this rule.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[a-f\d]{40}(?:[a-f\d]{24})?$/i;

/** The only paths that can skip the heavy jobs: Markdown at the root, docs pages and pictures, brand pictures. */
export const LIGHT_PATHS = [
  /^[^/]+\.md$/,
  /^docs\/.+\.(?:md|png|jpe?g|gif|webp)$/i,
  /^brand\/.+\.(?:png|jpe?g|gif|webp)$/i,
];

export const isLightPath = (file) =>
  typeof file === "string" && !/\p{Cc}/u.test(file) && !file.split("/").some((part) => !part || part === "." || part === "..")
  && LIGHT_PATHS.some((pattern) => pattern.test(file));

/**
 * The Cloudflare Workers that CI checks. `check` and `test` are root package scripts. `paths` are the files outside
 * `cloudflare/<name>/` that the Worker reads. `fast` tests run on the root dependencies in seconds, so the pre-push
 * check runs them too.
 */
export const WORKERS = [
  { name: "bug-reports", check: "bugs:check", test: "bugs:test", fast: true, paths: [] },
  { name: "composio-broker", check: "broker:check", test: "broker:test", fast: true, paths: ["shared/composio-storage.ts", "shared/connector-account-identity.ts", "shared/connector-account-link.ts"] },
  { name: "control-plane", check: "control-plane:check", test: "control-plane:test", fast: false, paths: ["companion/src/e2e/vectors/v1.json"] },
  { name: "push-relay", check: "push:check", test: "push:test", fast: true, paths: [] },
  { name: "updates", check: "updates:check", test: "updates:test", fast: true, paths: [] },
];

/** Files that every Worker reads: the dependencies, and the CI files that run the Workers. A path that ends in "/" is a folder. */
export const WORKER_INPUTS = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches/", ".github/workflows/ci.yml", "scripts/ci-heavy.mjs"];

const matches = (path, file) => (path.endsWith("/") ? file.startsWith(path) : file === path);

/** The Workers that a change to `files` can break. */
export function workersFor(files) {
  if (files.some((file) => WORKER_INPUTS.some((path) => matches(path, file)))) return [...WORKERS];
  return WORKERS.filter((worker) => files.some((file) => file.startsWith(`cloudflare/${worker.name}/`) || worker.paths.some((path) => matches(path, file))));
}

/**
 * The reason a change needs the heavy jobs, or null when it does not.
 * `named(text)` tells whether a source file contains `text`. It is true when unsure.
 */
export function heavyReason(files, named) {
  if (!Array.isArray(files) || files.length === 0) return "the list of changed files is empty or unreadable";
  for (const file of files) {
    if (!isLightPath(file)) return `${JSON.stringify(file)} can affect the build or a test`;
    // A test can name a file or the folder it sits in.
    const terms = file.endsWith(".md") ? [basename(file)] : [basename(file), dirname(file)];
    const hit = terms.find((term) => named(term));
    if (hit) return `a source file names ${JSON.stringify(hit)} (changed: ${file})`;
  }
  return null;
}

/** True when a tracked source file (not Markdown, not a picture, not binary) contains `text`. True also when git fails. */
export function sourceNames(text, cwd = process.cwd()) {
  try {
    execFileSync("git", ["grep", "-lIF", "-e", text, "--", ".", ":(exclude)*.md", ":(exclude)*.mdx", ":(exclude)pnpm-lock.yaml", ":(exclude)internal"], {
      cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
    });
    return true;
  } catch (error) {
    return error?.status === 1 ? false : true;
  }
}

function changedFiles(base, head) {
  const diff = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`, "--"], {
    encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
  });
  return diff && diff.endsWith("\0") ? diff.slice(0, -1).split("\0") : [];
}

/** Files that the native job reads besides its tests and their imports. A path that ends in "/" is a folder. */
export const NATIVE_INPUTS = ["native/", "scripts/prepare-job-fence.mjs", ".github/workflows/ci.yml", "scripts/ci-heavy.mjs"];

/** Files that the reset smoke job reads. A path that ends in "/" is a folder. */
export const RESET_INPUTS = [
  "electron/boot.mjs",
  "electron/delete-everything.mjs",
  "electron/delete-everything-access.mjs",
  "electron/delete-everything-trash-check.mjs",
  "electron/relaunch-after-exit.cjs",
  "electron/data-dir-lease.mjs",
  "electron/settings-folder.mjs",
  "electron/legacy-names.mjs",
  "electron/old-key.mjs",
  "scripts/reset-smoke/",
  "pnpm-lock.yaml",
  ".github/workflows/ci.yml",
  "scripts/ci-heavy.mjs",
];

/**
 * Files that the client part of the seira-wa job reads. A path that ends in "/" is a folder. Cargo and clippy also
 * read their configuration, and a workspace, from the folders above the crate.
 */
export const WHATSAPP_INPUTS = ["seira-wa/", ".cargo/", "Cargo.toml", "clippy.toml", ".clippy.toml", "scripts/scan-seira-wa-licenses.mjs", ".github/workflows/ci.yml", "scripts/ci-heavy.mjs"];

/** Files that decide what the phone workflow capture records. A path that ends in "/" is a folder. */
export const PHONE_FIXTURE_INPUTS = [
  "scripts/capture-companion-fixtures.mjs",
  "server/routes/workflows.ts",
  "server/workflows/",
  "server/host/workflow-host.ts",
  "server/host/workflow-routine-edits.ts",
  "server/host/workflow-starts.ts",
  "server/host/member-routines.ts",
  "server/routines.ts",
  "shared/workflows.ts",
  "packages/phone-protocol/src/workflows.ts",
  "companion/src/routes.ts",
  "server/testing/fake-claude-cli.ts",
  "server/testing/room-handoff-agent.ts",
  ".github/workflows/ci.yml",
  "scripts/ci-heavy.mjs",
];

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** The repository files the native tests import, directly or through other files, relative to `root`. */
export function nativeImports(root) {
  const seen = new Set();
  const visit = (file) => {
    const path = relative(root, file).split("\\").join("/");
    if (seen.has(path) || !existsSync(file)) return;
    seen.add(path);
    for (const match of readFileSync(file, "utf8").matchAll(IMPORT)) visit(resolve(dirname(file), match[1]));
  };
  const walk = (folder) => {
    if (!existsSync(folder)) return;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".test.mjs")) visit(path);
    }
  };
  walk(join(root, "native"));
  return [...seen].sort();
}

/** Whether a change to `files` can break the native job. */
export function nativeFor(files, imports) {
  return files.some((file) => NATIVE_INPUTS.some((path) => matches(path, file)) || imports.includes(file));
}

/** Whether a change to `files` can break the reset smoke job. */
export const resetFor = (files) => files.some((file) => RESET_INPUTS.some((path) => matches(path, file)));

/** Whether a change to `files` can break the client part of the seira-wa job. */
export const whatsappFor = (files) => files.some((file) => WHATSAPP_INPUTS.some((path) => matches(path, file)));

/** Whether a change to `files` can change the phone workflow capture. */
export const phoneFixturesFor = (files) => files.some((file) => PHONE_FIXTURE_INPUTS.some((path) => matches(path, file)));

/** The events whose diff decides the scope: a pull request, and a merge queue entry that holds the same change. */
export const DIFF_EVENTS = ["pull_request", "merge_group"];

/** The Workers that a CI run checks: every Worker, except for a diff event whose changed files name fewer. */
export function workersToRun(eventName, files) {
  return DIFF_EVENTS.includes(eventName) && Array.isArray(files) ? workersFor(files) : [...WORKERS];
}

/** Whether a CI run starts the native job: always, except for a diff event whose changed files cannot break it. */
export function nativeToRun(eventName, files, imports) {
  return DIFF_EVENTS.includes(eventName) && Array.isArray(files) ? nativeFor(files, imports) : true;
}

/** Whether a CI run starts the reset smoke job: always, except for a diff event whose changed files cannot break it. */
export function resetToRun(eventName, files) {
  return DIFF_EVENTS.includes(eventName) && Array.isArray(files) ? resetFor(files) : true;
}

/** Whether a CI run checks the WhatsApp client: always, except for a diff event whose changed files cannot break it. */
export function whatsappToRun(eventName, files) {
  return DIFF_EVENTS.includes(eventName) && Array.isArray(files) ? whatsappFor(files) : true;
}

/** Whether a CI run captures the phone workflows: always, except for a diff event whose changed files cannot change the capture. */
export function phoneFixturesToRun(eventName, files) {
  return DIFF_EVENTS.includes(eventName) && Array.isArray(files) ? phoneFixturesFor(files) : true;
}

export const workersOutput = (workers) => JSON.stringify(workers.map(({ name, check, test }) => ({ name, check, test })));

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { EVENT_NAME, BASE_SHA, HEAD_SHA, GITHUB_OUTPUT } = process.env;
  let reason = `the event is ${EVENT_NAME}, not a pull request or a merge queue entry`;
  let files = null;
  if (DIFF_EVENTS.includes(EVENT_NAME)) {
    try {
      if (![BASE_SHA, HEAD_SHA].every((sha) => typeof sha === "string" && SHA.test(sha))) throw new Error("missing or invalid commit SHAs");
      files = changedFiles(BASE_SHA, HEAD_SHA);
      reason = heavyReason(files, (text) => sourceNames(text));
    } catch (error) {
      files = null;
      reason = `the change could not be read (${error.message})`;
    }
  }
  const workers = workersToRun(EVENT_NAME, files);
  const native = nativeToRun(EVENT_NAME, files, nativeImports(resolve(dirname(fileURLToPath(import.meta.url)), "..")));
  console.log(reason ? `CI scope: heavy jobs run, because ${reason}` : "CI scope: documentation and pictures only, so only checks run");
  const reset = resetToRun(EVENT_NAME, files);
  const whatsapp = whatsappToRun(EVENT_NAME, files);
  const phoneFixtures = phoneFixturesToRun(EVENT_NAME, files);
  console.log(workers.length ? `CI scope: Workers that run: ${workers.map((worker) => worker.name).join(", ")}` : "CI scope: no Worker runs");
  console.log(native ? "CI scope: the native job runs" : "CI scope: the native job does not run");
  console.log(reset ? "CI scope: the reset smoke job runs" : "CI scope: the reset smoke job does not run");
  console.log(whatsapp ? "CI scope: the seira-wa job checks the WhatsApp client" : "CI scope: the seira-wa job leaves out the WhatsApp client");
  console.log(phoneFixtures ? "CI scope: the phone fixtures job runs" : "CI scope: the phone fixtures job does not run");
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `heavy=${reason ? "true" : "false"}\nworkers=${workersOutput(workers)}\nnative=${native}\nreset=${reset}\nwhatsapp=${whatsapp}\nphone_fixtures=${phoneFixtures}\n`);
}
