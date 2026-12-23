import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HELD_FORMAT } from "../../server/data-format.ts";
import { SAME_CLONE_RECORD } from "../src/clone-record.ts";

let root = "";
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Files = Record<string, string> | null;
function compare(live: Files, copy: Files, change: (to: string, from: string) => void = () => {}): number | null {
  rmSync(root, { recursive: true, force: true });
  root = mkdtempSync(join(tmpdir(), "seira-clone-record-"));
  for (const [side, files] of [["to", live], ["from", copy]] as const) {
    mkdirSync(join(root, side));
    if (!files) continue;
    mkdirSync(join(root, side, ".seira"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, side, ".seira", name), text);
  }
  change(join(root, "to", ".seira"), join(root, "from", ".seira"));
  return spawnSync("sh", ["-c", SAME_CLONE_RECORD.replaceAll("=/to/", `=${root}/to/`).replaceAll("=/from/", `=${root}/from/`)]).status;
}
const RECORD = "clone-move.json", MARKER = "data-format.json";

describe.skipIf(process.platform === "win32")("the comparison of a clone record with a copy's", () => {
  it("lets a copy go back with the same record, or on a server that has none", () => {
    expect(compare({ [RECORD]: "a" }, { [RECORD]: "a" })).toBe(0);
    expect(compare(null, { [RECORD]: "a" })).toBe(0);
    expect(compare({}, { [RECORD]: "a" })).toBe(0);
    expect(compare({ [MARKER]: '{"format": 1}' }, {})).toBe(0);
  });

  it("refuses another record, one that is gone from either side, and anything that is no plain file", () => {
    expect(compare({ [RECORD]: "a" }, { [RECORD]: "b" })).toBe(3);
    expect(compare({ [RECORD]: "a" }, {})).toBe(3);
    expect(compare({ [RECORD]: "a" }, null)).toBe(3);
    expect(compare({ [MARKER]: JSON.stringify({ format: HELD_FORMAT }, null, 2) }, { [RECORD]: "a" })).toBe(3);
    expect(compare({}, { [RECORD]: "a" }, (to) => symlinkSync("/nowhere", join(to, RECORD)))).toBe(3);
    expect(compare({ real: "a" }, { [RECORD]: "a" }, (to) => symlinkSync("real", join(to, RECORD)))).toBe(3);
    expect(compare({}, {}, (to) => symlinkSync("/nowhere", join(to, MARKER)))).toBe(3);
    expect(compare(null, { [RECORD]: "a" }, (to) => symlinkSync("/nowhere", to))).toBe(3);
  });

  it("is the one that update.sh runs", () => {
    expect(readFileSync(join(import.meta.dirname, "..", "..", "deploy", "update.sh"), "utf8")).toContain(`'${SAME_CLONE_RECORD}'`);
  });
});
