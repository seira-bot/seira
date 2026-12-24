import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { WHATSAPP_TARGETS, whatsappReleaseSchema } from "../server/whatsapp/release.ts";
import { buildEnv, namesLoader } from "./build-whatsapp-helper.mjs";
import { assetProblem, buildsIn, crateVersion, fileFor, LICENSES, MANIFEST, nextManifest, pin, publish, sbomFor, TARGETS, urlFor } from "./whatsapp-helper-release.mjs";

const COMMIT = "a".repeat(40);
const empty = { format: 1, version: null, builds: {}, previous: {} };
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

const sbomOf = (target: string, version: string) => JSON.stringify({ bomFormat: "CycloneDX", metadata: { component: { version, properties: [{ name: "seira:target", value: target }] } }, components: [{}] });

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "seira-wa-release-"));
  for (const target of WHATSAPP_TARGETS) {
    writeFileSync(join(folder, fileFor(target)), `program ${target}`);
    writeFileSync(join(folder, sbomFor(target)), sbomOf(target, "0.1.0"));
  }
  writeFileSync(join(folder, LICENSES), "licences");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** A GitHub that holds one release, with the few answers that the script reads. */
function github(options: { published?: boolean; draft?: boolean; tag?: string; corrupt?: string; lose?: string; late?: number; target?: string; badTag?: string; tagError?: boolean; early?: boolean } = {}) {
  const calls: string[][] = [];
  let tag = options.tag;
  let release: { id: number; tag_name: string; draft: boolean; target_commitish: string } | null =
    options.published || options.draft ? { id: 1, tag_name: "seira-wa-v0.1.0", draft: !options.published, target_commitish: "b".repeat(40) } : null;
  const assets = new Map<string, Buffer>();
  let late = options.late ?? 0;
  return {
    calls,
    api: async (path: string) => {
      if (path.includes("/assets")) return [...assets].map(([name, bytes]) => ({ name, state: "uploaded", size: bytes.length, digest: `sha256:${hash(name === options.corrupt ? "other" : bytes)}` }));
      return release && !(release.target_commitish === COMMIT && late-- > 0) ? [release] : [];
    },
    tagApi: () => options.tagError ? { ok: false, status: 502, error: "bad gateway" } : (tag ? { ok: true, body: JSON.stringify({ object: { type: "commit", sha: tag } }) } : { ok: false, status: 404, error: "" }),
    run: async (args: string[]) => {
      calls.push(args);
      if (args[1] === "upload") for (const file of args.slice(args.indexOf("--clobber") + 1)) if (basename(file) !== options.lose) assets.set(basename(file), readFileSync(file));
      if (args[1] === "upload" && options.early) release!.draft = false;
      if (args.includes("--target")) release = { id: 1, tag_name: args[2]!, draft: true, target_commitish: options.target ?? args[args.indexOf("--target") + 1]! };
      if (args.includes("--draft=false")) {
        release!.draft = false;
        tag = options.badTag ?? release!.target_commitish;
      }
    },
  };
}
const publishWith = (hub: ReturnType<typeof github>) => publish({ ...hub, folder, version: "0.1.0", commit: COMMIT, log: () => {}, sleep: async () => {} });
const published = (hub: ReturnType<typeof github>) => hub.calls.some((args) => args.includes("--draft=false"));

describe("the release of the WhatsApp program", () => {
  it("has a build for each target that the manifest knows", () => {
    expect(Object.keys(TARGETS)).toEqual([...WHATSAPP_TARGETS]);
    expect(crateVersion()).toMatch(/^\d+\.\d+\.\d+$/);
    expect(() => crateVersion('[package]\nname = "x"\n\n[dependencies]\nversion = "1.0.0"\n')).toThrow(/no plain version/);
  });

  it("publishes every build with its manifest, and never as the Latest release", async () => {
    const hub = github();
    await publishWith(hub);
    expect(hub.calls.map((args) => args[1])).toEqual(["create", "upload", "edit"]);
    for (const args of hub.calls.filter((each) => each[1] !== "upload")) expect(args).toContain("--latest=false");
    expect(hub.calls[0]).toEqual(expect.arrayContaining(["--draft", "--target", COMMIT]));
    expect(hub.calls[1]!.slice(hub.calls[1]!.indexOf("--clobber") + 1).map((file) => basename(file)).sort()).toEqual([...WHATSAPP_TARGETS.flatMap((target) => [fileFor(target), sbomFor(target)]), LICENSES, MANIFEST].sort());
    const manifest = whatsappReleaseSchema.parse(JSON.parse(readFileSync(join(folder, MANIFEST), "utf8")));
    expect(Object.keys(manifest.builds)).toEqual([...WHATSAPP_TARGETS]);
    expect(manifest.builds["win32-x64"]).toEqual({ url: urlFor("0.1.0", "win32-x64"), sha256: hash("program win32-x64"), bytes: 17 });
  });

  it("publishes nothing when a target is missing, empty or unknown", async () => {
    const hub = github();
    writeFileSync(join(folder, "other"), "x");
    await expect(publishWith(hub)).rejects.toThrow(/exactly/);
    rmSync(join(folder, "other"));
    writeFileSync(join(folder, fileFor("linux-x64")), "");
    await expect(publishWith(hub)).rejects.toThrow(/empty/);
    rmSync(join(folder, fileFor("linux-x64")));
    await expect(publishWith(hub)).rejects.toThrow(/exactly/);
    expect(hub.calls).toEqual([]);
  });

  it("publishes nothing when an SBOM is missing, damaged, or about another build", async () => {
    const hub = github();
    const file = join(folder, sbomFor("win32-x64"));
    for (const text of ["", "null", "{}", sbomOf("win32-arm64", "0.1.0"), sbomOf("win32-x64", "0.1.1"), sbomOf("win32-x64", "0.1.0").replace("[{}]", "[]")]) {
      writeFileSync(file, text);
      await expect(publishWith(hub), text).rejects.toThrow(/seira-wa-win32-x64\.cdx\.json is not/);
    }
    rmSync(file);
    await expect(publishWith(hub)).rejects.toThrow(/exactly/);
    expect(hub.calls).toEqual([]);
  });

  it("keeps the draft when GitHub does not hold exactly the files that were built", async () => {
    for (const options of [{ corrupt: fileFor("darwin-arm64") }, { lose: fileFor("darwin-arm64") }, { corrupt: sbomFor("darwin-arm64") }, { lose: sbomFor("darwin-arm64") }]) {
      const hub = github(options);
      await expect(publishWith(hub)).rejects.toThrow(/draft/);
      expect(published(hub)).toBe(false);
      rmSync(join(folder, MANIFEST));
    }
  });

  it("continues a draft, and refuses a version that is out or a tag on another commit", async () => {
    const draft = github({ draft: true });
    await publishWith(draft);
    expect(draft.calls[0]!.slice(0, 2)).toEqual(["release", "edit"]);
    expect(published(draft)).toBe(true);
    rmSync(join(folder, MANIFEST));
    for (const [options, message] of [[{ published: true }, /already published/], [{ tag: "c".repeat(40) }, /never moved/]] as const) {
      const hub = github(options);
      await expect(publishWith(hub)).rejects.toThrow(message);
      expect(hub.calls).toEqual([]);
    }
  });
});

describe("the checks before and after the release is public", () => {
  it("waits for a draft that the list shows late", async () => {
    const hub = github({ late: 3 });
    await publishWith(hub);
    expect(published(hub)).toBe(true);
  });

  it("stops for a draft on another commit, a tag that cannot be read and a wrong commit id", async () => {
    for (const options of [{ target: "d".repeat(40) }, { tagError: true }]) {
      const hub = github(options);
      await expect(publishWith(hub)).rejects.toThrow(/is not on|cannot read/);
      expect(published(hub)).toBe(false);
      rmSync(join(folder, MANIFEST), { force: true });
    }
    await expect(publish({ ...github(), folder, version: "0.1.0", commit: "main" })).rejects.toThrow(/40-character/);
  });

  it("stops when the release became public before its files were checked", async () => {
    const hub = github({ early: true });
    await expect(publishWith(hub)).rejects.toThrow(/is not on/);
    expect(published(hub)).toBe(false);
  });

  it("reports a tag that is not on the build commit after the release", async () => {
    await expect(publishWith(github({ badTag: "e".repeat(40) }))).rejects.toThrow(/points at e+, not at a+/);
  });

  it("wants the state, the size and the hash of each asset", () => {
    const expected = { a: { bytes: 3, sha256: "1".repeat(64) } };
    const asset = { name: "a", state: "uploaded", size: 3, digest: `sha256:${"1".repeat(64)}` };
    expect(assetProblem([asset], expected)).toBeNull();
    for (const change of [{ state: "starter" }, { size: 4 }, { digest: `sha256:${"2".repeat(64)}` }, { digest: null }, { name: "b" }]) {
      expect(assetProblem([{ ...asset, ...change }], expected), JSON.stringify(change)).toBeTruthy();
    }
  });
});

describe("the pins of the WhatsApp program", () => {
  const serve = (change: (url: string, body: string) => string = (_url, body) => body) => {
    const builds = buildsIn(folder, "0.2.0");
    const files = new Map<string, string>(WHATSAPP_TARGETS.map((target) => [urlFor("0.2.0", target), `program ${target}`]));
    files.set(urlFor("0.2.0", "linux-x64").replace(fileFor("linux-x64"), MANIFEST), JSON.stringify({ format: 1, version: "0.2.0", builds, previous: {} }));
    return (async (url: string) => (files.has(url) ? new Response(change(url, files.get(url)!)) : new Response("", { status: 404 }))) as unknown as typeof fetch;
  };

  it("pins the published files in the format that Seira reads", async () => {
    const manifest = await pin({ version: "0.2.0", current: empty, fetchImpl: serve(), log: () => {} });
    expect(whatsappReleaseSchema.parse(manifest)).toEqual({ format: 1, version: "0.2.0", builds: buildsIn(folder, "0.2.0"), previous: {} });
  });

  it("refuses a file that is not the one that the release lists", async () => {
    const changed = serve((url, body) => (url.endsWith(fileFor("linux-arm64")) ? `${body}!` : body));
    await expect(pin({ version: "0.2.0", current: empty, fetchImpl: changed, log: () => {} })).rejects.toThrow(/seira-wa-linux-arm64 is not the build/);
    const sameLength = serve((url, body) => (url.endsWith(fileFor("linux-arm64")) ? body.replace("p", "q") : body));
    await expect(pin({ version: "0.2.0", current: empty, fetchImpl: sameLength, log: () => {} })).rejects.toThrow(/seira-wa-linux-arm64 is not the build/);
    const listedSize = serve((url, body) => (url.endsWith(MANIFEST) ? body.replace('"bytes":17', '"bytes":18') : body));
    await expect(pin({ version: "0.2.0", current: empty, fetchImpl: listedSize, log: () => {} })).rejects.toThrow(/is not the build/);
    await expect(pin({ version: "0.3.0", current: empty, fetchImpl: serve(), log: () => {} })).rejects.toThrow(/404/);
  });

  it("moves the old hashes to `previous`, newest first, within the limit of the format", () => {
    let manifest: Parameters<typeof nextManifest>[0] = empty;
    for (let patch = 0; patch < 25; patch++) manifest = nextManifest(manifest, `1.0.${patch}`, buildsIn(folder, `1.0.${patch}`));
    whatsappReleaseSchema.parse(manifest);
    expect(manifest.previous["linux-x64"]!.map((entry: { version: string }) => entry.version).slice(0, 2)).toEqual(["1.0.23", "1.0.22"]);
    expect(manifest.previous["linux-x64"]).toHaveLength(20);
    expect(() => nextManifest(manifest, "1.0.24", {})).toThrow(/already pinned/);
    const again = whatsappReleaseSchema.parse(nextManifest(manifest, "1.0.23", buildsIn(folder, "1.0.23")));
    expect(again.previous["linux-x64"]![0]!.version).toBe("1.0.24");
  });
});

describe("the build environment of the WhatsApp program", () => {
  it("hides the folders of this computer and ignores its compiler flags", () => {
    const env = buildEnv("linux-x64-musl", { env: { RUSTFLAGS: "-Cdebuginfo=2", CFLAGS: "-O0", CARGO_HOME: join(folder, "cargo") }, repo: folder });
    expect(env).not.toHaveProperty("RUSTFLAGS");
    expect(env).not.toHaveProperty("CFLAGS");
    expect(env.CARGO_ENCODED_RUSTFLAGS).toBe(`--remap-path-prefix=${join(folder, "cargo")}=/cargo\x1f--remap-path-prefix=${join(folder, "seira-wa")}=/seira-wa`);
    expect(env.CFLAGS_x86_64_unknown_linux_musl).toContain(`-ffile-prefix-map=${join(folder, "cargo")}=/cargo`);
    expect(env.CC_x86_64_unknown_linux_musl).toBe("musl-gcc");
    expect(env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER).toBe("cc");
  });

  it("tells a static program from one that needs a loader", () => {
    const elf = (...types: number[]) => {
      const bytes = Buffer.alloc(64 + types.length * 56);
      bytes.writeBigUInt64LE(64n, 32);
      bytes.writeUInt16LE(56, 54);
      bytes.writeUInt16LE(types.length, 56);
      types.forEach((type, index) => bytes.writeUInt32LE(type, 64 + index * 56));
      return bytes;
    };
    expect(namesLoader(elf(1, 2, 7))).toBe(false);
    expect(namesLoader(elf(6, 3, 1))).toBe(true);
  });

  it("links the C runtime into the Windows program, and names the oldest macOS", () => {
    expect(buildEnv("win32-arm64").CARGO_ENCODED_RUSTFLAGS).toContain("-Ctarget-feature=+crt-static");
    expect(buildEnv("darwin-x64").MACOSX_DEPLOYMENT_TARGET).toBe("12.0");
  });
});
