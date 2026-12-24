import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import en from "./en.json";

// The composer's slash menu lists the built-in commands, each with a name and a short description. A language that translates
// some of those words must translate all of them, or one command reads in English in an otherwise
// translated menu (reported for /burst in Chinese).
const DIR = fileURLToPath(new URL(".", import.meta.url));
const packs = Object.fromEntries(
  readdirSync(DIR)
    .filter((name) => /^[a-z-]+\.json$/.test(name) && name !== "en.json" && name !== "source-hashes.json")
    .map((name) => [name.slice(0, -5), JSON.parse(readFileSync(`${DIR}${name}`, "utf8")) as Record<string, string>]),
);
const COMMAND_DESCRIPTIONS = Object.keys(en).filter((key) => /^composer\.(?:command\.\w+|mode\.\w+Note)$/.test(key));

it("translates every command's name and description, or none of them", () => {
  expect(COMMAND_DESCRIPTIONS).toContain("composer.command.burstNote");
  const missing = Object.entries(packs)
    .filter(([, pack]) => COMMAND_DESCRIPTIONS.some((key) => Object.hasOwn(pack, key)))
    .flatMap(([code, pack]) => COMMAND_DESCRIPTIONS.filter((key) => !Object.hasOwn(pack, key)).map((key) => `${code}: ${key}`));
  expect(missing).toEqual([]);
});

it("shows the whole /burst card in Chinese", () => {
  const burstKeys = Object.keys(en).filter(
    (key) => /^(?:server\.)?burst\./.test(key) || key === "composer.command.burstNote" || key === "activity.tool.team.burst",
  );
  expect(burstKeys.length).toBeGreaterThan(30);
  for (const code of ["zh", "zh-tw"]) {
    expect(burstKeys.filter((key) => !Object.hasOwn(packs[code]!, key)), code).toEqual([]);
  }
});
