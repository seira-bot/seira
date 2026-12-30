import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { REVIEWED_ASSETS } from "./skill-task-links.ts";

describe("the reviewed files of bundled skills", () => {
  // A wrong digest hides the whole skill from every bot, without a word.
  it.each([...REVIEWED_ASSETS])("pins the files that %s ships", (id, assets) => {
    const shipped = Object.fromEntries(Object.keys(assets).map((name) =>
      [name, createHash("sha256").update(readFileSync(join(process.cwd(), "skills", id, name))).digest("hex")]));
    expect(shipped).toEqual(assets);
  });
});
