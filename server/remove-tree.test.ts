import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { moveAside, removeTree } from "./remove-tree.ts";

let sandbox: string, root: string, outside: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seira-remove-tree-"));
  root = join(sandbox, "data");
  outside = join(sandbox, "outside");
  mkdirSync(join(root, "work", "deep", "er"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  writeFileSync(join(root, "work", "deep", "er", "a.txt"), "a");
});
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

// "win32" takes the path without open folders, which every system can run.
describe.each(process.platform === "linux" ? ["linux", "win32"] as const : ["win32"] as const)("removeTree (%s)", (platform) => {
  it("removes a folder with everything in it", async () => {
    await removeTree(root, join(root, "work"), platform);
    expect(existsSync(join(root, "work"))).toBe(false);
  });

  it("removes a link and never what it points at", async () => {
    symlinkSync(outside, join(root, "work", "deep", "linked"));
    symlinkSync(join(outside, "keep.txt"), join(root, "work", "file-link"));
    symlinkSync(outside, join(root, "top"));
    await removeTree(root, join(root, "work"), platform);
    await removeTree(root, join(root, "top"), platform);
    expect(existsSync(join(root, "work"))).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("refuses the root itself, a path outside it and a path behind a link", async () => {
    symlinkSync(outside, join(root, "linked"));
    for (const path of [root, outside, join(root, "..", "outside"), join(root, "linked", "keep.txt"), join(root, "work", "..", "..", "outside")]) {
      await expect(removeTree(root, path, platform)).rejects.toThrow("not inside the data folder");
    }
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("has nothing to do for a path that is not there", async () => {
    await expect(removeTree(root, join(root, "gone", "deeper"), platform)).resolves.toBeUndefined();
  });
});

describe.runIf(process.platform === "linux")("removeTree through open folders", () => {
  it("removes a read-only folder", async () => {
    chmodSync(join(root, "work", "deep", "er"), 0o500);
    await removeTree(root, join(root, "work"));
    expect(existsSync(join(root, "work"))).toBe(false);
  });

  // A root user passes every permission check, so this one proves something only as another user.
  it("moves a file and a read-only folder out of a read-only one", () => {
    mkdirSync(join(root, "bot", "memory"), { recursive: true });
    writeFileSync(join(root, "bot", "MEMORY.md"), "note");
    chmodSync(join(root, "bot", "memory"), 0o500);
    chmodSync(join(root, "bot"), 0o500);
    expect(moveAside(root, join(root, "bot", "MEMORY.md"), join(root, "note"))).toBe(true);
    chmodSync(join(root, "bot"), 0o500);
    expect(moveAside(root, join(root, "bot", "memory"), join(root, "aside"))).toBe(true);
    expect(existsSync(join(root, "bot", "memory"))).toBe(false);
    expect(existsSync(join(root, "aside"))).toBe(true);
  });

  it("removes the rest when an entry is nested too deep, and then says so", async () => {
    mkdirSync(join(root, "work", "a", ...Array.from({ length: 300 }, () => "d")), { recursive: true });
    for (const name of ["0", "b", "z"]) writeFileSync(join(root, "work", name), "x");
    await expect(removeTree(root, join(root, "work"))).rejects.toThrow("nested too deep");
    expect(readdirSync(join(root, "work"))).toEqual(["a"]);
  });

  it("never follows a parent folder that is swapped for a link", async () => {
    mkdirSync(join(outside, "work"));
    writeFileSync(join(outside, "work", "keep.txt"), "keep");
    for (let i = 0; i < 200; i++) {
      const parent = join(root, `p${i}`);
      mkdirSync(join(parent, "work"), { recursive: true });
      writeFileSync(join(parent, "work", "a"), "a");
      const removal = removeTree(root, join(parent, "work")).catch(() => {});
      for (let turn = 0; turn < i % 12; turn++) await new Promise((resolve) => setImmediate(resolve));
      renameSync(parent, join(sandbox, `moved${i}`));
      symlinkSync(outside, parent);
      await removal;
      expect(readFileSync(join(outside, "work", "keep.txt"), "utf8")).toBe("keep");
    }
  });

  it("never reaches a folder that is swapped in while it works", async () => {
    for (let i = 0; i < 300; i++) mkdirSync(join(root, "work", `d${i}`, "in"), { recursive: true });
    for (let i = 0; i < 50; i++) writeFileSync(join(outside, `f${i}`), "x");
    let stop = false;
    const swap = (async () => {
      for (let i = 0; !stop; i = (i + 1) % 300) {
        try {
          renameSync(join(root, "work", `d${i}`), join(sandbox, `moved-${i}-${Math.random()}`));
          symlinkSync(outside, join(root, "work", `d${i}`));
        } catch { /* already removed */ }
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    await removeTree(root, join(root, "work")).catch(() => {});
    stop = true;
    await swap;
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    for (let i = 0; i < 50; i++) expect(existsSync(join(outside, `f${i}`))).toBe(true);
  });
});

/** A mount needs its own user namespace, which some hosts forbid. */
const mounts = process.platform === "linux" && spawnSync("unshare", ["-rm", "true"]).status === 0;
describe.runIf(mounts)("removeTree and a mounted folder", () => {
  it.each(["work", "work/deep/mounted"])("leaves a folder mounted at %s as it is", (place) => {
    mkdirSync(join(root, place), { recursive: true });
    const code = `import(${JSON.stringify(new URL("./remove-tree.ts", import.meta.url).href)}).then(({ removeTree }) => removeTree(process.argv[1], process.argv[1] + "/work")).then(() => console.log("removed"), (error) => console.log(error.message))`;
    const run = spawnSync("unshare", ["-rm", "sh", "-c", 'mount --bind "$1" "$2/$3" && exec "$4" --experimental-strip-types -e "$5" "$2"', "sh", outside, root, place, process.execPath, code], { encoding: "utf8" });
    expect(run.stdout.trim(), run.stderr).toContain("mounted");
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });
});
