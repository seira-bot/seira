import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compare, findMarks, scan, sourceTrees, unread } from "./scan-seira-wa-licenses.mjs";

const marks = (text: string) => findMarks(Buffer.from(text), "a.rs");
const COMMIT = "a".repeat(40);

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "license-scan-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, content: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const registry = (name: string) => ({ id: name, name, version: "1.0.0", source: "registry+https://github.com/rust-lang/crates.io-index", manifest_path: join(root, name, "Cargo.toml") });
const fromGit = (name: string, folder: string) => ({ id: name, name, version: "1.0.0", source: `git+https://example.invalid/team/engine?rev=${COMMIT}#${COMMIT}`, manifest_path: join(root, folder, "Cargo.toml") });
const own = { id: "own", name: "own", version: "0.0.0", source: null, manifest_path: "/own/Cargo.toml" };
const metadata = (...packages: object[]) => ({ packages: [own, ...packages], resolve: { root: "own" } });

describe("findMarks", () => {
  it.each([
    "// SPDX-License-Identifier: AGPL-3.0-only",
    "// SPDX-License-Identifier: GPL-2.0-or-later",
    "/* spdx: gpl-3.0 */",
    "license = \"MIT OR LGPL-2.1-or-later\"",
    "Licensed under the GPLv3.",
    "MODULE_LICENSE(\"GPL\");",
    "// GNU Affero General Public License",
    "GNU GENERAL PUBLIC LICENCE",
    "GNU Public License, version 3",
    "// under the terms of the gpl",
    "// Agpl licensed",
    "// Copyright 2023 Signal Messenger, LLC.",
    "// Copyright 2020 Signal Foundation",
    "// Copyright (C) 2014 Open Whisper Systems",
    "// OpenWhisperSystems",
  ])("finds %s", (text) => {
    expect(marks(`fn a() {}\n${text}\nfn b() {}\n`)).toEqual([{ line: 2, text }]);
  });

  it("finds a header that wraps between two words", () => {
    expect(marks("// under the GNU General\n// Public License\n")).toEqual([{ line: 1, text: "// under the GNU General" }]);
    expect(marks("/*\r\n * by Signal\r\n * Messenger\r\n */")).toEqual([{ line: 2, text: "* by Signal" }]);
  });

  it("finds a mark at the end of a long file", () => {
    expect(marks(`${"let x = 1;\n".repeat(20_000)}// AGPL-3.0`)).toEqual([{ line: 20_001, text: "// AGPL-3.0" }]);
  });

  it("finds a mark in UTF-16 text and in Latin-1 text", () => {
    expect(findMarks(Buffer.from("\ufeff// GPL-3.0\n", "utf16le"), "a.txt")).toHaveLength(1);
    expect(findMarks(Buffer.from("// caf\u00e9, GPL-3.0\n", "latin1"), "a.c")).toHaveLength(1);
  });

  it.each(["src/a.rs", "a.S", "a.unknown", "LICENSE"])("reads %s as text even with a zero byte in it", (file) => {
    expect(findMarks(Buffer.from("// \0\n// SPDX-License-Identifier: AGPL-3.0-only\n"), file)).toHaveLength(1);
    expect(findMarks(Buffer.from("// \0\n// the GPL\n"), file)).toHaveLength(1);
  });

  it("finds long names, versions and SPDX tags in a binary file, and ignores three letters that occur by chance", () => {
    for (const text of ["GNU General Public License", "Signal Messenger, LLC", "AGPL-3.0-only", "GPLv2", "SPDX-License-Identifier: GPL"]) {
      expect(findMarks(Buffer.from(`\0\x01 ${text} \0`), "a.o"), text).toHaveLength(1);
    }
    expect(findMarks(Buffer.from("\0\x01%GPL%gpl2\0"), "a.o")).toEqual([]);
  });

  it.each(["pub lgpl: LOGPALETTE,", "GPLinkDomain", "CONTENT_GPLOG", "general public", "signal the messenger", "Apache-2.0"])("ignores %s", (text) => {
    expect(marks(text)).toEqual([]);
  });

  it("cuts a long line around the mark and keeps control characters out of the log", () => {
    const [mark] = marks(`${"a ".repeat(5_000)}\x1b[31m GPL-3.0 ${"b ".repeat(5_000)}`);
    expect(mark!.text.length).toBeLessThanOrEqual(200);
    expect(mark!.text).toContain("GPL-3.0");
    expect(mark!.text).not.toContain("\x1b");
  });
});

describe("sourceTrees", () => {
  it("lists each dependency, and the whole repository of a git dependency once", () => {
    put("one/Cargo.toml", "");
    put("engine/.git/HEAD", "");
    const trees = sourceTrees(metadata(registry("one"), fromGit("engine-core", "engine/crates/core"), fromGit("engine", "engine")));
    expect(trees).toEqual([
      { folder: join(root, "engine"), name: "engine", version: COMMIT },
      { folder: join(root, "one"), name: "one", version: "1.0.0" },
    ]);
  });

  it("includes a path dependency", () => {
    expect(sourceTrees(metadata({ ...registry("local"), source: null })).map(({ name }) => name)).toEqual(["local"]);
  });

  it("refuses a git source that it cannot tie to a commit or a checkout", () => {
    expect(() => sourceTrees(metadata({ ...fromGit("engine", "engine"), source: "git+https://example.invalid/team/engine?branch=main" }))).toThrow("without a commit");
    expect(() => sourceTrees(metadata(fromGit("engine", "engine")))).toThrow("no git checkout");
  });
});

describe("unread", () => {
  const lock = '[[package]]\nname = "own"\nversion = "0.0.0"\n\n[[package]]\nname = "one"\nversion = "1.0.0"\n';

  it("names each locked package that the metadata leaves out", () => {
    expect(unread(lock, metadata(registry("one")))).toEqual([]);
    expect(unread(lock, metadata())).toEqual(["one 1.0.0"]);
  });

  it("refuses a lock file that it cannot read", () => {
    expect(() => unread("", metadata())).toThrow("names no package");
  });
});

describe("scan", () => {
  it("reads every folder and file type, except the git folder", () => {
    const header = "// AGPL-3.0-only\n";
    for (const file of ["Cargo.toml", "src/deep/copied.rs", ".hidden/a", "LICENSE", ".git/config"]) put(`one/${file}`, file === "Cargo.toml" ? "" : header);
    const { files, findings } = scan(sourceTrees(metadata(registry("one"))));
    expect(files).toBe(4);
    expect(findings.map(({ file }) => file).sort()).toEqual([".hidden/a", "LICENSE", "src/deep/copied.rs"]);
    expect(findings[0]).toMatchObject({ package: "one", version: "1.0.0", sha256: createHash("sha256").update(header).digest("hex"), marks: [{ line: 1, text: "// AGPL-3.0-only" }] });
  });

  it("finds a file outside the used packages of a git repository", () => {
    put("engine/.git/HEAD", "");
    put("engine/crates/core/Cargo.toml", "");
    put("engine/tools/copied.rs", "// Copyright Signal Messenger, LLC\n");
    const { findings } = scan(sourceTrees(metadata(fromGit("engine-core", "engine/crates/core"))));
    expect(findings).toMatchObject([{ package: "engine", version: COMMIT, file: "tools/copied.rs" }]);
  });

  it("accepts a link inside the tree, and refuses a link out of it", () => {
    put("one/a.md", "");
    put("outside.md", "");
    symlinkSync("a.md", join(root, "one/b.md"));
    expect(scan(sourceTrees(metadata(registry("one")))).files).toBe(1);
    symlinkSync("../outside.md", join(root, "one/c.md"));
    expect(() => scan(sourceTrees(metadata(registry("one"))))).toThrow("not a file of its own package");
  });

  it("refuses a dependency with no source", () => {
    mkdirSync(join(root, "one"));
    expect(() => scan(sourceTrees(metadata(registry("one"))))).toThrow("no source files");
  });
});

describe("compare", () => {
  const finding = { package: "one", version: "1.0.0", file: "README.md", sha256: "0".repeat(64), marks: [] };
  const { marks: _, ...entry } = { ...finding, reason: "Names a different package." };

  it("accepts a known finding only for the same package, version, file and content", () => {
    expect(compare([finding], [entry])).toEqual({ fresh: [], accepted: [entry], outdated: [] });
    for (const change of [{ package: "two" }, { version: "1.0.1" }, { file: "src/a.rs" }, { sha256: "1".repeat(64) }]) {
      const changed = { ...finding, ...change };
      expect(compare([changed], [entry])).toEqual({ fresh: [changed], accepted: [], outdated: [entry] });
    }
  });

  it("refuses a known finding without a reason", () => {
    expect(() => compare([finding], [{ ...entry, reason: " " }])).toThrow("has no reason");
  });
});

describe.skipIf(process.platform === "win32")("the command", () => {
  const script = fileURLToPath(new URL("./scan-seira-wa-licenses.mjs", import.meta.url));

  /** Runs the real script with a `cargo` that logs its arguments and prints the metadata. */
  function command({ known = [], locked = ["own", "one"] }: { known?: object[]; locked?: string[] } = {}) {
    put("own/Cargo.toml", "");
    put("own/Cargo.lock", locked.map((name) => `[[package]]\nname = "${name}"\nversion = "${name === "own" ? "0.0.0" : "1.0.0"}"\n`).join("\n"));
    put("known.json", JSON.stringify(known));
    put("one/Cargo.toml", "");
    put("metadata.json", JSON.stringify(metadata(registry("one"))));
    put("bin/cargo", `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(join(root, "arguments.json"))}, JSON.stringify(process.argv.slice(2)));\nfs.writeSync(1, fs.readFileSync(${JSON.stringify(join(root, "metadata.json"))}));\n`);
    chmodSync(join(root, "bin/cargo"), 0o755);
    const result = spawnSync(process.execPath, [script, "--manifest", join(root, "own/Cargo.toml"), "--known", join(root, "known.json")], {
      encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}` },
    });
    expect(result.error).toBeUndefined();
    return result;
  }

  const HEADER = "// AGPL-3.0-only\n";
  const entry = { package: "one", version: "1.0.0", file: "src/a.rs", sha256: createHash("sha256").update(HEADER).digest("hex"), reason: "Synthetic." };

  it("passes when nothing is found, and asks cargo for the locked graph with all features", () => {
    const result = command();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("no new finding");
    expect(JSON.parse(readFileSync(join(root, "arguments.json"), "utf8"))).toEqual([
      "metadata", "--format-version", "1", "--locked", "--all-features", "--manifest-path", join(root, "own/Cargo.toml"),
    ]);
  });

  it("passes with a known finding, and prints it with its reason", () => {
    put("one/src/a.rs", HEADER);
    const result = command({ known: [entry] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("known finding in one 1.0.0, src/a.rs: Synthetic.");
  });

  it.each([
    ["src/a.rs", HEADER],
    ["tests/a.rs", HEADER],
    ["src/large.rs", `${"let x = 1;\n".repeat(200_000)}${HEADER}`],
  ])("fails for a new finding in %s", (file, content) => {
    put(`one/${file}`, content);
    const result = command();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`one 1.0.0, ${file} (sha256 `);
    expect(result.stderr).toContain("AGPL-3.0-only");
    expect(result.stdout).not.toContain("no new finding");
  });

  it("fails for a known finding that matches no file", () => {
    const result = command({ known: [entry] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("one 1.0.0, src/a.rs matches no file");
  });

  it("fails for a locked package that the metadata leaves out", () => {
    const result = command({ locked: ["own", "one", "two"] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("two 1.0.0 is in the lock file");
  });
});

describe("the list of known findings", () => {
  it("names packages of the lock file only", () => {
    const read = (path: string) => readFileSync(new URL(`../seira-wa/${path}`, import.meta.url), "utf8");
    const known = JSON.parse(read("license-findings.json")) as { package: string; version: string }[];
    const lock = read("Cargo.lock");
    for (const entry of known) expect(lock).toContain(`name = "${entry.package}"\nversion = "${entry.version}"\n`);
  });
});
