import { describe, expect, it } from "vitest";

import { ATTRIBUTION_PATHS, compare, findLines, findMatches, findPackagingIdentity, lineHash, lowerBaseline, OLD_NAME, withoutKept } from "./check-brand-names.mjs";

const find = (files: Record<string, string>) => findMatches(Object.keys(files), (path: string) => files[path]);

describe("old upstream names", () => {
  it("matches the old names and not ordinary words", () => {
    for (const line of ["OMB_HOME=1", "x-omb-signature", "omb_pd_abc", "omb.1", "OpenMausBot", "MausBot", "milind-soni/x", "omb-sync"]) {
      expect(OLD_NAME.test(line), line).toBe(true);
    }
    for (const line of ["bomb", "combo", "tomb", "Omber", "seira"]) {
      expect(OLD_NAME.test(line), line).toBe(false);
    }
  });

  it("skips attribution files", () => {
    expect([...ATTRIBUTION_PATHS]).toContain("NOTICE");
    expect(find({ NOTICE: "OpenMausBot", "b.ts": "clean" })).toEqual({});
  });

  it("does not count an allowed token alone on a line", () => {
    const text = [
      'const SUFFIX = ".ombbackup";',
      "see https://github.com/milind-soni/OpenMausBot/pull/2547",
      "fixed in milind-soni/OpenMausBot#2547",
      'const v = request.headers.get("x-omb-poller");',
    ].join("\n");
    expect(find({ "f.ts": text })).toEqual({});
  });

  it("still checks the rest of a line that holds an allowed token", () => {
    const lines = [
      'const a = ".ombbackup"; const label = "OpenMausBot";',
      'const h = request.headers.get("x-omb-poller"); send({ "x-omb-cloud-power": "asleep" });',
      "see https://github.com/milind-soni/OpenMausBot/pull/2547 and milind-soni/OpenMausBot/releases/x",
      'headers.get("x-omb-a") ?? headers.get("x-omb-b") + "omb_pd_"',
    ];
    for (const line of lines) {
      expect(withoutKept(line), line).toMatch(OLD_NAME);
      expect(Object.keys(find({ "f.ts": line })), line).toEqual(["f.ts"]);
    }
  });

  it("counts two lines that differ only in spaces inside a string as two lines", () => {
    const one = 'const a = "omb  x";';
    const two = 'const a = "omb x";';
    const found = find({ "a.ts": `${one}\n${two}` });
    expect(new Set(found["a.ts"]).size).toBe(2);
    const baseline = { "a.ts": [lineHash(two)] };
    expect(compare(find({ "a.ts": one }), baseline)).toEqual([{ path: "a.ts", line: lineHash(one), found: 1, allowed: 0 }]);
  });

  it("keeps no line text in the baseline: only 16-character hashes", () => {
    const text = 'const home = "/home/ada/.openmausbot";';
    const found = find({ "a.ts": text });
    expect(found["a.ts"]).toEqual([lineHash(text)]);
    expect(found["a.ts"][0]).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(found)).not.toContain("/home/");
    expect(lineHash("  a b ")).toBe(lineHash("a b"));
    expect(lineHash("a   b")).not.toBe(lineHash("a b"));
    expect(lineHash("a")).not.toBe(lineHash("b"));
    expect(findLines(["a.ts"], () => text)).toEqual({ "a.ts": [text] });
  });

  it("fails a replacement at the same count", () => {
    const old = 'const x = "omb.1";\nconst y = "OMB_HOME";';
    const baseline = find({ "a.ts": old });
    const swapped = find({ "a.ts": 'const x = "omb.1";\nconst y = "omb_new";' });
    expect(Object.values(swapped)[0]).toHaveLength(2);
    expect(compare(swapped, baseline)).toEqual([{ path: "a.ts", line: lineHash('const y = "omb_new";'), found: 1, allowed: 0 }]);
  });

  it("fails a new path, a rise in repeats, and passes the same or fewer", () => {
    expect(compare({ "new.ts": ["omb"] }, {})).toHaveLength(1);
    expect(compare({ "a.ts": ["omb", "omb"] }, { "a.ts": ["omb"] })).toEqual([{ path: "a.ts", line: "omb", found: 2, allowed: 1 }]);
    expect(compare({ "a.ts": ["omb"] }, { "a.ts": ["omb"] })).toEqual([]);
    expect(compare({ "a.ts": ["omb"] }, { "a.ts": ["omb", "omb"] })).toEqual([]);
  });

  it("--update only lowers: it drops gone entries and never adds a path, a line or a repeat", () => {
    const baseline = { "a.ts": ["omb", "omb", "OMB_X"], "gone.ts": ["omb"] };
    const found = { "a.ts": ["omb", "OMB_NEW"], "new.ts": ["omb"] };
    expect(lowerBaseline(found, baseline)).toEqual({ "a.ts": ["omb"] });
    expect(lowerBaseline({ "a.ts": ["omb", "omb", "omb"] }, { "a.ts": ["omb"] })).toEqual({ "a.ts": ["omb"] });
  });
});

describe("packaging identity", () => {
  const files = (pkg: unknown, builder: string) => (path: string) => {
    if (path === "package.json") return JSON.stringify(pkg);
    if (path === "electron-builder.yml") return builder;
    throw new Error("missing");
  };

  it("passes the Seira identity, and a credit in contributors", () => {
    const read = files({ author: { name: "Seira" }, contributors: [{ name: "Milind Soni" }] }, "deb:\n  maintainer: Seira <1+seira-bot@users.noreply.github.com>\n  vendor: Seira\n");
    expect(findPackagingIdentity(read)).toEqual([]);
  });

  it("fails the spaced name and the handle in the author field", () => {
    expect(findPackagingIdentity(files({ author: { name: "Milind Soni" } }, ""))).toHaveLength(1);
    expect(findPackagingIdentity(files({ author: { name: "Seira", email: "1+milind-soni@users.noreply.github.com" } }, ""))).toHaveLength(1);
    expect(findPackagingIdentity(files({ author: "Milind Soni <a@b.c>" }, ""))).toHaveLength(1);
  });

  it("fails the old name in the maintainer, company, vendor and copyright fields", () => {
    for (const key of ["maintainer", "vendor", "companyName", "publisherName", "copyright"]) {
      expect(findPackagingIdentity(files({ author: { name: "Seira" } }, `deb:\n  ${key}: Milind Soni <x@y.z>\n`)), key).toHaveLength(1);
    }
  });

  it("ignores the old name in a field that is not an identity, and a missing file", () => {
    expect(findPackagingIdentity(files({ author: { name: "Seira" } }, "  description: Thanks to Milind Soni\n"))).toEqual([]);
    expect(findPackagingIdentity(() => { throw new Error("missing"); })).toEqual([]);
  });
});
