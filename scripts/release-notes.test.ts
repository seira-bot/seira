import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RELEASE_NOTES } from "../src/lib/release-notes";
import { ALL_CHANGES, noteItems, plain, releaseBody } from "./release-notes.mjs";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const notesSource = read("../src/lib/release-notes.ts");
const locale = JSON.parse(read("../src/locales/en.json")) as Record<string, string>;
const script = new URL("./release-notes.mjs", import.meta.url).pathname;
const strings = (items: Record<string, [string, string]>) =>
  Object.fromEntries(Object.entries(items).flatMap(([id, [title, body]]) => [[`releaseNotes.items.${id}.title`, title], [`releaseNotes.items.${id}.body`, body]]));

describe("GitHub release notes", () => {
  it.each(RELEASE_NOTES.map((note) => [note.version, note] as const))("reads the items of %s from the source and lists each one", (version, note) => {
    expect(noteItems(notesSource, version)).toEqual(note.items.map(({ id, kind }) => ({ id, kind })));
    const body = releaseBody(version, { notesSource, locale });
    expect(body.split("\n").filter((line) => line.startsWith("- **"))).toHaveLength(note.items.length);
    expect(body.endsWith(`\n\n${ALL_CHANGES}\n`)).toBe(true);
  });

  it("groups the items by kind, in a fixed section order", () => {
    const source = `{ version: "9.9.9", items: [ { id: "a", icon: Bug, kind: "fixed" }, { id: "b", icon: Bug, kind: "new" }, { id: "c", icon: Bug, kind: "fixed" } ] }`;
    expect(releaseBody("9.9.9", { notesSource: source, locale: strings({ a: ["A", "Text a."], b: ["B", "Text b."], c: ["C", "C."] }) }))
      .toBe(`## New\n\n- **B**: Text b.\n\n## Fixed\n\n- **A**: Text a.\n- **C**\n\n${ALL_CHANGES}\n`);
  });

  it("uses one section when an item has no kind", () => {
    const source = `{ version: "9.9.9", items: [ { id: "a", icon: Bug, kind: "fixed" }, { id: "b", icon: Bug } ] }`;
    expect(releaseBody("9.9.9", { notesSource: source, locale: strings({ a: ["A", "Text a."], b: ["B", "Text b."] }) }))
      .toBe(`## What's new\n\n- **A**: Text a.\n- **B**: Text b.\n\n${ALL_CHANGES}\n`);
  });

  it("never mentions an account, links an issue or formats the text of a note", () => {
    expect(plain("Type @Operations or #12, *now* <b>")).toBe("Type @<!-- -->Operations or #<!-- -->12, \\*now\\* \\<b\\>");
    expect(plain("Type @ and a name")).toBe("Type @ and a name");
  });

  it("fails for a bad version, a version with no entry, and an item with no text", () => {
    for (const version of [undefined, "", "1.2", "v1.2.3"]) expect(() => releaseBody(version as string, { notesSource, locale })).toThrow(/1\.2\.3/);
    expect(() => releaseBody("9.9.9", { notesSource, locale })).toThrow(/no entry for 9\.9\.9/);
    expect(() => releaseBody("9.9.9", { notesSource: `{ version: "9.9.9", items: [ { id: "nope", icon: Bug } ] }`, locale })).toThrow(/"nope"/);
  });

  it("prints the text on the command line, and exits 1 for a version with no entry", () => {
    const version = RELEASE_NOTES[0]!.version;
    const good = spawnSync("node", [script, "--version", version], { encoding: "utf8" });
    expect(good.status).toBe(0);
    expect(good.stdout).toBe(releaseBody(version, { notesSource, locale }));
    expect(spawnSync("node", [script, "--version", "9.9.9"], { encoding: "utf8" }).status).toBe(1);
  });

  it("imports only node: modules, because a job that can write runs it", () => {
    for (const [, from] of read("./release-notes.mjs").matchAll(/^import .* from "([^"]+)";$/gm)) expect(from).toMatch(/^node:/);
  });
});
