// Writes the CycloneDX SBOM of one release build of `seira-wa`, and fails when seira-wa/deny.toml does not accept the licence of a part (docs/releasing.md).
// It needs only Node and Cargo, because the job that builds a release installs no package.
// `cargo metadata` alone lists too much: it also turns on the features that only the test packages ask for. So `cargo tree` names the
// parts and `cargo metadata` describes them. Packages for the tests are not in the program and are left out. Packages that only build it are listed.
// Exit status: 0 done, 1 a licence is refused or an input is not understood, 2 wrong use.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BUILD_OPTIONS, buildEnv } from "./build-whatsapp-helper.mjs";
import { CheckError, sbomFor, TARGETS } from "./whatsapp-helper-release.mjs";

const crate = fileURLToPath(new URL("../seira-wa/", import.meta.url));
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const readText = (file) => readFileSync(join(crate, file), "utf8").replaceAll("\r\n", "\n");
const cargo = (args, env) => execFileSync("cargo", args, { cwd: crate, env, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] });

/** The tables of a TOML file that uses only plain keys, basic strings, booleans and arrays. Anything else is an error. */
export function readTables(text) {
  const tables = { "": [{}] };
  let table = tables[""][0];
  const lines = text.split(/\r?\n/).map((line) => line.replace(/("(?:[^"\\]|\\.)*")|#.*/g, (_all, string) => string ?? "").trim());
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line) continue;
    const header = /^\[([A-Za-z0-9_.-]+)\]$|^\[\[([A-Za-z0-9_.-]+)\]\]$/.exec(line);
    if (header) {
      const name = header[1] ?? header[2];
      if (header[1] && tables[name]) throw new CheckError(`the table ${name} is there twice`);
      (tables[name] ??= []).push((table = {}));
      continue;
    }
    const [, key, start] = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line) ?? [];
    if (!key || Object.hasOwn(table, key)) throw new CheckError(`cannot read the line: ${line}`);
    let value = start;
    while (value.startsWith("[") && !value.endsWith("]") && index + 1 < lines.length) value += lines[++index];
    try {
      table[key] = JSON.parse(value.replace(/,\s*\]$/, "]"));
    } catch {
      throw new CheckError(`cannot read the value of ${key}`);
    }
  }
  return tables;
}

const isList = (value) => Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string");

/** The accepted licences of deny.toml. A licence rule that this script does not know is an error, so it cannot be missed. */
export function readPolicy(text) {
  const tables = readTables(text);
  const only = (table, keys, where) => {
    for (const key of Object.keys(table)) if (!keys.includes(key)) throw new CheckError(`deny.toml: ${where} has the rule ${key}, which the SBOM check does not know`);
  };
  for (const name of Object.keys(tables)) {
    if (name.startsWith("licenses.") && name !== "licenses.exceptions") throw new CheckError(`deny.toml: the SBOM check does not know ${name}`);
  }
  const licenses = tables.licenses?.[0] ?? {};
  only(licenses, ["allow", "unused-allowed-license"], "licenses");
  if (!isList(licenses.allow)) throw new CheckError("deny.toml has no list of accepted licences");
  const exceptions = (tables["licenses.exceptions"] ?? []).map((entry) => {
    only(entry, ["name", "version", "allow"], "licenses.exceptions");
    const version = /^=(\d+\.\d+\.\d+\S*)$/.exec(entry.version ?? "")?.[1];
    if (typeof entry.name !== "string" || !version || !isList(entry.allow)) throw new CheckError(`deny.toml: the exception for ${entry.name} needs a name, one exact version and a list of licences`);
    return { name: entry.name, version, allow: entry.allow };
  });
  return { allow: licenses.allow, exceptions };
}

/** The SPDX form of the licence in a Cargo.toml. Cargo still takes the old `/` for OR. */
export const spdx = (license) => license.replaceAll("/", " OR ").replace(/\s+/g, " ").trim();

/** Whether `accepts` lets a person use the package: one side of an OR is enough, and an AND needs both. AND binds before OR. */
export function satisfies(expression, accepts) {
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? [];
  let next = 0;
  const wrong = () => new CheckError(`"${expression}" is not an SPDX expression`);
  const word = () => {
    const token = tokens[next++];
    if (!/^[A-Za-z0-9][A-Za-z0-9.:+-]*$/.test(token ?? "") || /^(?:and|or|with)$/i.test(token)) throw wrong();
    return token;
  };
  const term = () => {
    if (tokens[next] === "(") {
      next++;
      const result = either();
      if (tokens[next++] !== ")") throw wrong();
      return result;
    }
    const license = word();
    if (tokens[next] !== "WITH") return accepts(license);
    next++;
    return accepts(`${license} WITH ${word()}`);
  };
  const chain = (operator, side, join) => () => {
    let result = side();
    while (tokens[next] === operator) {
      next++;
      result = join(side(), result);
    }
    return result;
  };
  const both = chain("AND", term, (a, b) => a && b);
  const either = chain("OR", both, (a, b) => a || b);
  const result = either();
  if (next !== tokens.length) throw wrong();
  return result;
}

/** Why the policy refuses a package, or null. */
export function licenseProblem({ name, version, license }, { allow, exceptions }) {
  if (!license?.trim()) return `${name} ${version} names no licence`;
  const own = exceptions.filter((entry) => entry.name === name && entry.version === version).flatMap((entry) => entry.allow);
  const accepted = new Set([...allow, ...own]);
  try {
    return satisfies(spdx(license), (id) => accepted.has(id)) ? null : `${name} ${version} has the licence ${spdx(license)}, which seira-wa/deny.toml does not accept`;
  } catch (error) {
    return `${name} ${version}: ${error.message}`;
  }
}

/** The packages that `cargo tree --prefix depth` prints, each with the packages that it uses directly. The first one is the root. */
export function readTree(text) {
  const parts = new Map();
  const path = [];
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const [, depth, name, version] = /^(\d+)([A-Za-z_][\w-]*) v(\S+)(?: \(.*\))?$/.exec(line) ?? [];
    if (!name || Number(depth) > path.length || (Number(depth) === 0) !== (parts.size === 0)) throw new CheckError(`cannot read the line of cargo tree: ${line}`);
    const key = `${name} ${version}`;
    path.length = Number(depth);
    if (path.length) parts.get(path.at(-1)).add(key);
    if (!parts.has(key)) parts.set(key, new Set());
    path.push(key);
  }
  if (parts.size < 2) throw new CheckError("cargo tree lists no dependency");
  return parts;
}

/** The SHA-256 of each crates.io package in Cargo.lock. */
export function readChecksums(lock) {
  const found = lock.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\nsource = "([^"]+)"\nchecksum = "([0-9a-f]{64})"$/gm);
  return new Map([...found].filter(([, , , source]) => source === CRATES_IO).map(([, name, version, , checksum]) => [`${name} ${version}`, checksum]));
}

function component({ name, version, license, source, repository }, checksums) {
  const purl = `pkg:cargo/${name}@${encodeURIComponent(version)}`;
  const base = { type: "library", name, version, licenses: [{ expression: spdx(license) }] };
  const vcs = /^https?:\/\//.test(repository ?? "") ? [{ type: "vcs", url: repository }] : [];
  if (source === CRATES_IO) {
    const checksum = checksums.get(`${name} ${version}`);
    if (!checksum) throw new CheckError(`Cargo.lock has no SHA-256 for ${name} ${version}`);
    const url = `https://static.crates.io/crates/${name}/${name}-${encodeURIComponent(version)}.crate`;
    return { ...base, "bom-ref": purl, purl, hashes: [{ alg: "SHA-256", content: checksum }], externalReferences: [{ type: "distribution", url }, ...vcs] };
  }
  const git = /^git\+(https:\/\/[^?#]+)(?:\?[^#]*)?#([0-9a-f]{40})$/.exec(source ?? "");
  if (!git) throw new CheckError(`${name} ${version} comes from ${source ? "an unknown source" : "a folder"}, not from crates.io or a git commit`);
  const pinned = `${purl}?vcs_url=${encodeURIComponent(`git+${git[1]}@${git[2]}`)}`;
  return { ...base, "bom-ref": pinned, purl: pinned, externalReferences: [{ type: "vcs", url: git[1], comment: `commit ${git[2]}` }] };
}

/** The SBOM of one target. The same lock file and target give the same bytes on every computer of one system. */
export function sbom({ target, tree, metadata, lock, policy }) {
  const packages = Map.groupBy(metadata.packages, ({ name, version }) => `${name} ${version}`);
  const parts = readTree(tree);
  const described = [...parts.keys()].map((key) => {
    const found = packages.get(key) ?? [];
    if (found.length !== 1) throw new CheckError(`cargo metadata lists ${key} ${found.length} times`);
    return found[0];
  });
  const [root, ...libraries] = described;
  if (root.id !== metadata.resolve.root) throw new CheckError(`cargo tree starts at ${root.name}, not at the program`);
  const problems = described.map((entry) => licenseProblem(entry, policy)).filter(Boolean).sort();
  if (problems.length) throw new CheckError(`${problems.length} refused:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);

  const checksums = readChecksums(lock);
  const components = libraries.map((entry) => component(entry, checksums)).sort((a, b) => byText(a["bom-ref"], b["bom-ref"]));
  const rootRef = `${root.name}@${root.version}`;
  const refs = new Map([[rootRef.replace("@", " "), rootRef], ...components.map((entry) => [`${entry.name} ${entry.version}`, entry["bom-ref"]])]);
  const content = {
    metadata: {
      component: {
        type: "application",
        "bom-ref": rootRef,
        name: root.name,
        version: root.version,
        licenses: [{ expression: spdx(root.license) }],
        properties: [
          { name: "seira:target", value: target },
          { name: "seira:cargo:target", value: TARGETS[target].triple },
          { name: "seira:cargo:options", value: BUILD_OPTIONS.join(" ") },
          { name: "seira:cargo-lock:sha256", value: sha256(lock) },
        ],
      },
    },
    components,
    dependencies: [...parts].map(([key, uses]) => ({ ref: refs.get(key), dependsOn: [...uses].map((use) => refs.get(use)).sort(byText) })).sort((a, b) => byText(a.ref, b.ref)),
  };
  // CycloneDX wants a UUID. Version 8 is the one for a value that the maker derives, here from the content.
  const hex = sha256(JSON.stringify(content));
  const serialNumber = `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  return { bomFormat: "CycloneDX", specVersion: "1.5", serialNumber, version: 1, ...content };
}

function main([target, out, ...more]) {
  if (!Object.hasOwn(TARGETS, target ?? "") || !out || more.length) {
    console.error(`Usage: node scripts/whatsapp-helper-sbom.mjs <${Object.keys(TARGETS).join("|")}> <folder>`);
    process.exitCode = 2;
    return;
  }
  const env = buildEnv(target);
  const { triple } = TARGETS[target];
  const metadata = JSON.parse(cargo(["metadata", "--format-version", "1", ...BUILD_OPTIONS, "--filter-platform", triple], env));
  const tree = cargo(["tree", ...BUILD_OPTIONS, "--target", triple, "--edges", "normal,build", "--prefix", "depth", "--format", "{p}", "--charset", "ascii"], env);
  const bom = sbom({ target, tree, metadata, lock: readText("Cargo.lock"), policy: readPolicy(readText("deny.toml")) });
  mkdirSync(resolve(out), { recursive: true });
  const file = join(resolve(out), sbomFor(target));
  writeFileSync(file, `${JSON.stringify(bom, null, 2)}\n`);
  console.log(`${file}: ${bom.components.length} parts, every licence is accepted`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`whatsapp-helper-sbom: ${error.message}`);
    process.exitCode = 1;
  }
}
