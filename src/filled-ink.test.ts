import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const FILLS = ["accent", "danger", "success"] as const;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

function inkSelectors(css: string, fill: string): string[] {
  const rule = new RegExp(`([^{}]+)\\{\\s*color:\\s*var\\(--color-${fill}-ink\\)(\\s*!important)?;\\s*\\}`, "g");
  return [...css.matchAll(rule)].flatMap((match) => match[1]!.split(",").map((selector) => `${selector.trim()}${match[2] ? " !important" : ""}`));
}

describe("filled accent, danger and success surfaces", () => {
  const css = readFileSync(join(SRC, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const code = sources(SRC).map((path) => readFileSync(path, "utf8")).join("\n");

  for (const fill of FILLS) {
    it(`give their ink to every ${fill} fill class a component uses`, () => {
      const used = new Set([...code.matchAll(new RegExp(`(?<![\\w-])(!?bg-${fill}!?)(?![\\w/-])`, "g"))].map((match) => match[1]!));
      const covered = inkSelectors(css, fill);
      for (const name of used) expect(covered).toContain(`.${name.replaceAll("!", "\\!")}${name.includes("!") ? " !important" : ""}`);
    });
  }
});
