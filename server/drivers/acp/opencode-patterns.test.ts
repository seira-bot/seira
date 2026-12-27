import { describe, expect, it } from "vitest";

import { matches, overlap, rulesFor, strictest, type Rule } from "./opencode-patterns.ts";

const rules = (...list: Array<[resource: string, effect: string]>): Rule[] => list.map(([resource, effect]) => ({ action: "shell", resource, effect }));
const answer = (list: Rule[], value: string) => list.findLast((rule) => matches(rule.resource, value))?.effect;

describe("the patterns of OpenCode", () => {
  it.each([
    ["ls *", "ls", true], ["ls *", "ls -la", true], ["ls *", "lsof", false], ["ls*", "lsof", true], ["ls", "ls -la", false],
    ["?.ts", "a.ts", true], ["?.ts", "ab.ts", false], ["a.c", "abc", false], ["src\\*", "src/a", true], ["*", "a\nb", true], ["x **", "x", false],
  ])("%s and %s: %s", (pattern, value, expected) => {
    expect(matches(pattern, value)).toBe(expected);
  });

  it("take no longer for many wildcards", () => {
    const stars = "*a".repeat(5_000), text = "a".repeat(5_000);
    expect([matches(stars, text), matches(`${stars}b`, text), matches(`${"*?".repeat(5_000)}b`, text)]).toEqual([true, false, false]);
    expect(overlap(`/${"*a".repeat(500)}*`, "/srv/*")).toHaveLength(1);
  });

  it("have an end to the work of one turn", () => {
    const work = { left: 10_000 }, list = rules(...Array.from({ length: 150 }, (_, index): [string, string] => [`*a*b*${index}*`, "deny"]));
    expect(strictest(rules(["*", "ask"], ["src/*", "allow"]), list, "mine", false, work)).toBeUndefined();
    expect(overlap("a*", "*b", false, work)).toBeUndefined();
  });

  it("name an action too", () => {
    const list = ["*", "ed?t", "edi", "edit*", "e.it", "edit *"].map((action, index) => ({ action, resource: String(index), effect: "ask" }));
    expect(rulesFor(list, "edit").map((rule) => [rule.action, rule.resource])).toEqual([["edit", "0"], ["edit", "1"], ["edit", "3"], ["edit", "5"]]);
  });

  it.each<[string, string, string[]]>([
    ["*", "git *", ["git *"]], ["git *", "git", ["git"]], ["git *", "* push", ["git push", "git * push"]], ["src/*", "*.ts", ["src/*.ts"]],
    ["src/*", "docs/*", []], ["a?c", "ab*", ["abc"]], ["x *", "x?*", ["x ", "x ?*"]], ["../shared/*", "*.pem", ["../shared/*.pem"]],
  ])("%s and %s have in common: %s", (one, other, both) => {
    expect(overlap(one, other)?.sort()).toEqual(both.sort());
    expect(overlap(other, one)?.sort()).toEqual(both.sort());
  });

  it("have a name in common without its case only where the system ignores it", () => {
    expect([overlap("Src/*", "src/*"), overlap("Src/*", "src/*", true)]).toEqual([[], ["Src/*"]]);
  });

  it("give up when too many patterns would be needed", () => {
    const many = (letter: string) => `${`*${letter}`.repeat(12)}*`;
    expect(overlap(many("a"), many("b"))).toBeUndefined();
    expect(strictest(rules(["*", "ask"], [many("a"), "deny"]), rules([many("b"), "allow"]), "mine")).toBeUndefined();
  });

  it.each<[string, Rule[], Rule[], Rule[]]>([
    ["a refusal of all but one", rules(["*", "ask"], ["*", "allow"]), rules(["*", "deny"], ["git *", "allow"]), rules(["*", "deny"], ["git *", "allow"])],
    ["the same without an answer of the person's", rules(["*", "ask"]), rules(["*", "deny"], ["git *", "allow"]), rules(["*", "deny"], ["git *", "ask"])],
    ["a list that lifts a refusal of the person's", rules(["*", "ask"], ["rm -i *", "deny"]), rules(["rm *", "deny"], ["rm -i *", "allow"]), rules(["rm *", "deny"], ["rm -i *", "deny"])],
    ["a list that only allows", rules(["*", "ask"], ["rm *", "deny"]), rules(["*", "allow"]), []],
    ["a question about what the person allows", rules(["*", "ask"], ["git *", "allow"], ["rm *", "deny"]), rules(["*", "ask"]), rules(["*", "ask"], ["git *", "ask"], ["rm *", "deny"])],
  ])("hold an answer to the stricter one: %s", (_what, mine, theirs, more) => {
    expect(strictest(mine, theirs, "mine")).toEqual(more);
  });

  it("hold every answer to the stricter one, and change no other", () => {
    let seed = 5;
    const random = (below: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) % below;
    const text = (parts: string[], most: number) => Array.from({ length: random(most + 1) }, () => parts[random(parts.length)]).join("");
    const list = (length: number) => rules(...Array.from({ length }, (): [string, string] => [text(["*", "?", " ", " *", "a", "b", "/", "**"], 4), ["allow", "ask", "deny"][random(3)]!]));
    for (let round = 0; round < 1_500; round += 1) {
      const mine = [...rules(["*", "ask"]), ...list(random(4))], theirs = list(1 + random(4));
      for (const standing of ["mine", "theirs"] as const) {
        const all = [...standing === "mine" ? mine : theirs, ...strictest(mine, theirs, standing)!];
        for (let check = 0; check < 8; check += 1) {
          const value = text(["a", "b", " ", "/", "ab"], 5), own = answer(mine, value)!, other = answer(theirs, value);
          const expected = other === undefined ? standing === "mine" ? own : undefined : ["allow", "ask", "deny"].findLast((effect) => effect === own || effect === other);
          expect([mine, theirs, value, answer(all, value)]).toEqual([mine, theirs, value, expected]);
        }
      }
    }
  });
});
