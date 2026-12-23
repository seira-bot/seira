// Reads the source of every locked dependency of seira-wa and fails on a mark of the GPL family or of Signal Messenger.
// `cargo deny` reads package metadata only, so it cannot see a file that was copied from another project.
// Usage: node scripts/scan-seira-wa-licenses.mjs [--manifest <Cargo.toml>] [--known <findings.json>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// A header can wrap, so comment signs and line ends may stand between two words.
const GAP = "[^A-Za-z0-9]{1,40}";
const PHRASES = [
  new RegExp(`(?:general|gnu)${GAP}public${GAP}licen[cs]e`, "gi"),
  new RegExp(`signal${GAP}(?:messenger|foundation)`, "gi"),
  /open[^A-Za-z0-9]{0,40}whisper[^A-Za-z0-9]{0,40}systems/gi,
];
// `lgpl: LOGPALETTE` is a field of the Windows API.
const SHORT_NAME = /(?<![A-Za-z])[al]?gpl(?!: LOGPALETTE)(?:v|s|ed)?(?![A-Za-z])/gi;
// Three letters occur by chance in a binary file, so there the short name needs a version or an SPDX tag.
const SHORT_NAME_IN_BINARY = [/[AL]?GPL[-v ]\d/g, /SPDX-License-Identifier[^\n]{0,120}GPL/gi];
// Only a file with one of these names and a zero byte counts as binary. Every other file is read as text.
const BINARY = new Set([".a", ".aac", ".bin", ".blb", ".crl", ".csr", ".dat", ".der", ".desc", ".fst", ".gz", ".h264", ".jpg", ".lib", ".mp4", ".o", ".p8", ".pdf", ".png", ".raw", ".zst"]);
const TEXT_LIMIT = 200;

/** The marks in one file, one for each line. Zero bytes are left out, so UTF-16 text is found too. */
export function findMarks(bytes, file) {
  const binary = BINARY.has(extname(file).toLowerCase()) && bytes.includes(0);
  const text = bytes.toString("latin1").replaceAll("\0", "");
  const lines = new Map();
  for (const pattern of [...PHRASES, ...(binary ? SHORT_NAME_IN_BINARY : [SHORT_NAME])]) {
    for (const { index } of text.matchAll(pattern)) {
      const start = text.lastIndexOf("\n", index - 1) + 1;
      if (lines.has(start)) continue;
      const end = text.indexOf("\n", index);
      const line = text.slice(start, end === -1 ? undefined : end);
      const from = Math.max(0, index - start - TEXT_LIMIT / 2);
      lines.set(start, line.slice(from, from + TEXT_LIMIT).replace(/[^\x20-\x7e]/g, " ").trim());
    }
  }
  return [...lines].sort(([a], [b]) => a - b).map(([start, line]) => ({ line: text.slice(0, start).split("\n").length, text: line }));
}

function* filesIn(folder, root = realpathSync(folder)) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== ".git") yield* filesIn(path, root);
    } else if (entry.isFile()) {
      yield path;
    } else if (!entry.isSymbolicLink() || !realpathSync(path).startsWith(root + sep)) {
      throw new Error(`${path} is not a file of its own package`);
    }
  }
}

function checkoutRoot(folder) {
  for (let root = folder; dirname(root) !== root; root = dirname(root)) {
    if (existsSync(join(root, ".git"))) return root;
  }
  throw new Error(`${folder} is in no git checkout`);
}

/** The source trees to read. A git dependency counts as its whole repository, not only the packages that seira-wa uses. */
export function sourceTrees({ packages, resolve: graph }) {
  const trees = new Map();
  for (const { id, name, version, source, manifest_path: manifest } of packages) {
    if (id === graph.root) continue;
    const git = /^git\+[^?#]*\/([^/?#]+?)(?:\.git)?(?:\?[^#]*)?#([0-9a-f]{40})$/.exec(source ?? "");
    if (source?.startsWith("git+") && !git) throw new Error(`${name} ${version} has a git source without a commit`);
    const folder = git ? checkoutRoot(dirname(manifest)) : dirname(manifest);
    trees.set(folder, git ? { folder, name: git[1], version: git[2] } : { folder, name, version });
  }
  return [...trees.values()].sort((a, b) => (`${a.name} ${a.version}` < `${b.name} ${b.version}` ? -1 : 1));
}

/** The packages of the lock file that the metadata leaves out, so nothing would read them. */
export function unread(lockText, { packages }) {
  const read = new Set(packages.map(({ name, version }) => `${name} ${version}`));
  const locked = [...lockText.matchAll(/^\[\[package\]\]\r?\nname = "([^"]+)"\r?\nversion = "([^"]+)"/gm)].map(([, name, version]) => `${name} ${version}`);
  if (locked.length === 0) throw new Error("the lock file names no package");
  return locked.filter((name) => !read.has(name));
}

/** Every file with a mark, with its digest, so that a known finding covers one exact file. */
export function scan(trees) {
  let files = 0;
  const findings = [];
  for (const { folder, name, version } of trees) {
    let own = 0;
    for (const path of filesIn(folder)) {
      own += 1;
      const bytes = readFileSync(path);
      const marks = findMarks(bytes, path);
      if (marks.length === 0) continue;
      findings.push({ package: name, version, file: relative(folder, path).split(sep).join("/"), sha256: createHash("sha256").update(bytes).digest("hex"), marks });
    }
    if (own === 0) throw new Error(`${name} ${version} has no source files in ${folder}`);
    files += own;
  }
  return { files, findings };
}

/** Splits the findings into new and known ones. A known finding that matches nothing is out of date. */
export function compare(findings, known) {
  for (const entry of known) {
    if (typeof entry.reason !== "string" || !entry.reason.trim()) throw new Error(`the known finding ${entry.package} ${entry.file} has no reason`);
  }
  const same = (a, b) => ["package", "version", "file", "sha256"].every((key) => a[key] === b[key]);
  return {
    fresh: findings.filter((finding) => !known.some((entry) => same(entry, finding))),
    accepted: known.filter((entry) => findings.some((finding) => same(entry, finding))),
    outdated: known.filter((entry) => !findings.some((finding) => same(entry, finding))),
  };
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const option = (name, fallback) => (argv.includes(name) ? resolve(argv[argv.indexOf(name) + 1]) : join(root, fallback));
  const manifest = option("--manifest", "seira-wa/Cargo.toml");
  const knownPath = option("--known", "seira-wa/license-findings.json");
  const args = ["metadata", "--format-version", "1", "--locked", "--all-features", "--manifest-path", manifest];
  const metadata = JSON.parse(execFileSync("cargo", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] }));

  const missing = unread(readFileSync(join(dirname(manifest), "Cargo.lock"), "utf8"), metadata);
  const trees = sourceTrees(metadata);
  const { files, findings } = scan(trees);
  const { fresh, accepted, outdated } = compare(findings, JSON.parse(readFileSync(knownPath, "utf8")));

  console.log(`license scan: read ${files} files of ${trees.length} source trees`);
  for (const entry of accepted) console.log(`license scan: known finding in ${entry.package} ${entry.version}, ${entry.file}: ${entry.reason}`);
  for (const name of missing) console.error(`license scan: ${name} is in the lock file, but cargo metadata does not list it`);
  for (const entry of outdated) console.error(`license scan: the known finding ${entry.package} ${entry.version}, ${entry.file} matches no file. Remove or renew it.`);
  for (const { package: name, version, file, sha256, marks } of fresh) {
    console.error(`license scan: ${name} ${version}, ${file} (sha256 ${sha256})`);
    for (const { line, text } of marks) console.error(`  line ${line}: ${text}`);
  }
  if (missing.length + outdated.length + fresh.length > 0) process.exitCode = 1;
  else console.log("license scan: no new finding");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
