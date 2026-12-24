import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TARGETS } from "./whatsapp-helper-release.mjs";
import { licenseProblem, readChecksums, readPolicy, readTables, readTree, satisfies, sbom, spdx } from "./whatsapp-helper-sbom.mjs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const DENY = read("../seira-wa/deny.toml");
const LOCK = read("../seira-wa/Cargo.lock");
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const REV = "a".repeat(40);
const policy = readPolicy(DENY);
const locked = (name: string) => [...readChecksums(LOCK).keys()].find((key) => key.startsWith(`${name} `))!.split(" ")[1]!;

interface Package { id: string; name: string; version: string; license: string | null; source: string | null; repository: string | null }

/** What Cargo says about a program with one crates.io package, one git package, and one package that only its tests use. */
function cargo(license: string | null = "MIT/Apache-2.0") {
  const log = locked("log");
  const packages: Package[] = [
    { id: "path+file:///home/person/seira-wa#1.2.3", name: "seira-wa", version: "1.2.3", license: "Apache-2.0", source: null, repository: null },
    { id: "log", name: "log", version: log, license, source: CRATES_IO, repository: "https://github.com/rust-lang/log" },
    { id: "client", name: "client", version: "0.8.0", license: "MIT", source: `git+https://github.com/example/client?rev=${REV}#${REV}`, repository: null },
    { id: "tempfile", name: "tempfile", version: "3.0.0", license: "GPL-3.0-only", source: CRATES_IO, repository: null },
  ];
  const tree = `0seira-wa v1.2.3 (/home/person/seira-wa)\n1client v0.8.0 (https://github.com/example/client?rev=${REV}#aaaaaaaa)\n2log v${log}\n1log v${log} (*)\n`;
  return { tree, metadata: { packages, resolve: { root: packages[0]!.id } } };
}
const make = (change: Partial<Parameters<typeof sbom>[0]> = {}) => sbom({ target: "linux-x64", lock: LOCK, policy, ...cargo(), ...change });

describe("the licence rules of the WhatsApp program", () => {
  it("are read as a full TOML reader reads them", () => {
    const full = parse(DENY) as { licenses: { allow: string[]; exceptions: { name: string; version: string; allow: string[] }[] } };
    expect(policy.allow).toEqual(full.licenses.allow);
    expect(policy.exceptions).toEqual(full.licenses.exceptions.map((entry) => ({ ...entry, version: entry.version.slice(1) })));
  });

  it("stop on a rule or a value that the check does not know", () => {
    const base = '[licenses]\nallow = ["MIT"]\n';
    expect(readPolicy(base)).toEqual({ allow: ["MIT"], exceptions: [] });
    for (const [text, message] of [
      ["", /no list of accepted licences/],
      ["[licenses]\nallow = []\n", /no list of accepted licences/],
      [`${base}deny = ["ISC"]\n`, /the rule deny/],
      [`${base}exceptions = [{ name = "a", allow = ["ISC"] }]\n`, /cannot read the value of exceptions/],
      [`${base}[[licenses.clarify]]\nname = "a"\nexpression = "MIT"\n`, /does not know licenses\.clarify/],
      [`${base}[[licenses.exceptions]]\nname = "a"\nallow = ["ISC"]\n`, /one exact version/],
      [`${base}[[licenses.exceptions]]\nname = "a"\nversion = "1.0.0"\nallow = ["ISC"]\n`, /one exact version/],
      [`${base}[[licenses.exceptions]]\nname = "a"\nversion = "=1.0.0"\nallow = ["ISC"]\nreason = "b"\n`, /the rule reason/],
      [`${base}[licenses]\n`, /twice/],
      [`${base}allow = ["ISC"]\n`, /cannot read the line/],
      [`${base}licenses.allow = ["ISC"]\n`, /cannot read the line/],
    ] as const) expect(() => readPolicy(text), text).toThrow(message);
  });

  it("keep a # inside a string, and drop a comment inside a list", () => {
    expect(readTables('[a]\nb = [ # one\n  "x#y", # two\n  "z",\n]\nc = true # three\n')).toEqual({ "": [{}], a: [{ b: ["x#y", "z"], c: true }] });
  });
});

describe("a licence expression", () => {
  const accepts = (expression: string, ...allow: string[]) => satisfies(expression, (id) => allow.includes(id));

  it("needs both sides of an AND, one side of an OR, and binds AND first", () => {
    expect(accepts("MIT OR GPL-3.0-only", "MIT")).toBe(true);
    expect(accepts("GPL-3.0-only OR MIT", "MIT")).toBe(true);
    expect(accepts("MIT AND GPL-3.0-only", "MIT")).toBe(false);
    expect(accepts("GPL-3.0-only AND MIT", "MIT")).toBe(false);
    expect(accepts("MIT OR ISC AND GPL-3.0-only", "MIT")).toBe(true);
    expect(accepts("(MIT OR ISC) AND GPL-3.0-only", "MIT")).toBe(false);
    expect(accepts("(MIT OR Apache-2.0) AND Unicode-3.0", "MIT", "Unicode-3.0")).toBe(true);
    expect(accepts(spdx("GPL-3.0-only/MIT"), "MIT")).toBe(true);
  });

  it("counts a licence with an exception, or with a later version, as a different licence", () => {
    expect(accepts("Apache-2.0 WITH LLVM-exception", "Apache-2.0")).toBe(false);
    expect(accepts("Apache-2.0 WITH LLVM-exception", "Apache-2.0 WITH LLVM-exception")).toBe(true);
    expect(accepts("Apache-2.0 WITH LLVM-exception OR MIT", "MIT")).toBe(true);
    expect(accepts("Apache-2.0+", "Apache-2.0")).toBe(false);
  });

  it("is refused when it is not a whole expression", () => {
    for (const text of ["", "MIT OR", "OR MIT", "MIT Apache-2.0", "(MIT", "MIT)", "(MIT GPL-3.0-only", "MIT or ISC", "MIT WITH", "MIT, ISC", "()"]) {
      expect(() => accepts(text, "MIT", "ISC", "Apache-2.0"), text).toThrow(/not an SPDX expression/);
    }
  });

  it("uses an exception of deny.toml for that package and version only", () => {
    const [exception] = policy.exceptions;
    const part = { name: exception!.name, version: exception!.version, license: exception!.allow[0]! };
    expect(licenseProblem(part, policy)).toBeNull();
    expect(licenseProblem({ ...part, version: "99.0.0" }, policy)).toMatch(/does not accept/);
    expect(licenseProblem({ ...part, name: "other" }, policy)).toMatch(/does not accept/);
  });
});

describe("the SBOM of one build", () => {
  it("lists the packages of the build with their source, and no folder of this computer", () => {
    const bom = make();
    expect(bom.components.map((part) => part.name)).toEqual(["client", "log"]);
    expect(bom.components[0]!.purl).toBe(`pkg:cargo/client@0.8.0?vcs_url=git%2Bhttps%3A%2F%2Fgithub.com%2Fexample%2Fclient%40${REV}`);
    expect(bom.components[1]).toMatchObject({ licenses: [{ expression: "MIT OR Apache-2.0" }], hashes: [{ alg: "SHA-256", content: readChecksums(LOCK).get(`log ${locked("log")}`) }] });
    const [client, log] = bom.components.map((part) => part["bom-ref"]);
    expect(bom.dependencies).toEqual([{ ref: client, dependsOn: [log] }, { ref: log, dependsOn: [] }, { ref: "seira-wa@1.2.3", dependsOn: [client, log] }]);
    expect(JSON.stringify(bom)).not.toContain("person");
  });

  it("is the same for the same input, and has its own number for each target", () => {
    expect(make()).toEqual(make());
    expect(make().serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(make({ target: "darwin-x64" }).serialNumber).not.toBe(make().serialNumber);
  });

  it("stops for a package from a folder, without a checksum, or that Cargo does not describe once", () => {
    const local = cargo();
    local.metadata.packages[2]!.source = null;
    expect(() => make(local)).toThrow(/client 0\.8\.0 comes from a folder/);
    expect(() => make({ lock: "" })).toThrow(/no SHA-256 for log/);
    const unknown = cargo();
    unknown.metadata.packages.splice(1, 1);
    expect(() => make(unknown)).toThrow(/lists log \S+ 0 times/);
    // One of two packages with the same name and version could hide the licence of the other.
    const twice = cargo();
    twice.metadata.packages.push({ ...twice.metadata.packages[2]!, id: "other", license: "GPL-3.0-only" });
    expect(() => make(twice)).toThrow(/lists client 0\.8\.0 2 times/);
    const short = cargo();
    short.metadata.packages[2]!.source = "git+https://github.com/example/client#aaaaaaaa";
    expect(() => make(short)).toThrow(/client 0\.8\.0 comes from an unknown source/);
    const elsewhere = cargo();
    elsewhere.metadata.resolve.root = "log";
    expect(() => make(elsewhere)).toThrow(/not at the program/);
  });

  it("stops when it cannot read the tree", () => {
    for (const tree of ["", "0seira-wa v1.2.3\n", "seira-wa v1.2.3\n", "0a v1.0.0\n2b v1.0.0\n", "0a v1.0.0\n0b v1.0.0\n"]) expect(() => readTree(tree), tree).toThrow(/cargo tree/);
  });
});

describe.skipIf(process.platform === "win32")("the SBOM command", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "seira-wa-sbom-"));
    writeFileSync(join(folder, "cargo"), '#!/bin/sh\necho "$RUSTFLAGS|$*" >> "$ANSWERS/calls"\ncat "$ANSWERS/$1"\n', { mode: 0o755 });
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const run = (license: string | null, target = "linux-x64") => {
    const { tree, metadata } = cargo(license);
    writeFileSync(join(folder, "tree"), tree);
    writeFileSync(join(folder, "metadata"), JSON.stringify(metadata));
    const script = fileURLToPath(new URL("whatsapp-helper-sbom.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, target, join(folder, "out")], { encoding: "utf8", env: { ...process.env, RUSTFLAGS: "--cfg own", ANSWERS: folder, PATH: `${folder}${delimiter}${process.env.PATH}` } });
    return { ...result, written: existsSync(join(folder, "out", `seira-wa-${target}.cdx.json`)) };
  };

  it("writes the file when every licence is accepted", () => {
    expect(run("MIT")).toMatchObject({ status: 0, stderr: "", written: true });
  });

  it("asks Cargo for the packages of the release build of the target", () => {
    for (const [target, triple] of [["linux-x64", "x86_64-unknown-linux-gnu"], ["win32-arm64", "aarch64-pc-windows-msvc"]] as const) {
      rmSync(join(folder, "calls"), { force: true });
      expect(run("MIT", target)).toMatchObject({ status: 0, written: true });
      const calls = readFileSync(join(folder, "calls"), "utf8").trim().split("\n");
      expect(calls.map((call) => call.split("|")[1])).toEqual([
        `metadata --format-version 1 --locked --features client --filter-platform ${triple}`,
        `tree --locked --features client --target ${triple} --edges normal,build --prefix depth --format {p} --charset ascii`,
      ]);
      expect(calls.join()).not.toContain("--cfg own");
    }
  });

  it("fails and writes nothing for a refused licence and for a missing one", () => {
    for (const [license, message] of [["GPL-3.0-only", "has the licence GPL-3.0-only"], ["MIT AND GPL-3.0-only", "has the licence MIT AND GPL-3.0-only"], [null, "names no licence"]] as const) {
      const result = run(license);
      expect(result, message).toMatchObject({ status: 1, written: false });
      expect(result.stderr).toContain(message);
    }
  });
});

describe("the licence texts that ship with the WhatsApp program", () => {
  it.skipIf(process.platform === "win32")("are asked from Cargo for every target that is built", () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-wa-licences-"));
    try {
      writeFileSync(join(folder, "cargo"), '#!/bin/sh\necho "$*" >> "$ANSWERS/calls"\necho \'{"packages":[],"resolve":{"root":"a","nodes":[{"id":"a","deps":[]}]}}\'\n', { mode: 0o755 });
      const script = fileURLToPath(new URL("../third_party/seira-wa/generate.mjs", import.meta.url));
      // The answer has no packages, so --check finds a difference and writes nothing.
      const result = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8", env: { ...process.env, ANSWERS: folder, PATH: `${folder}${delimiter}${process.env.PATH}` } });
      expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining("does not match") });
      const asked = readFileSync(join(folder, "calls"), "utf8").trim().split("\n").map((call) => /--filter-platform (\S+)$/.exec(call)?.[1]);
      expect(asked).toEqual(Object.values(TARGETS).map(({ triple }) => triple));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("name the packages that only the Windows ARM build has", () => {
    const names = read("../third_party/seira-wa/THIRD_PARTY_LICENSES.txt").split("\n").map((line) => line.split(" | ")[0]);
    for (const name of ["windows-sys", "windows-targets", "windows_aarch64_msvc"]) expect(names).toContain(`${name} ${name === "windows-sys" ? "0.52.0" : "0.52.6"}`);
  });
});
