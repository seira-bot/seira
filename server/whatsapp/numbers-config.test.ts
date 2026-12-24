import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openNumbersConfig, parseNumbersConfig, type WaNumbersConfig } from "./numbers-config.ts";

const sample = (): WaNumbersConfig => ({
  numbers: [
    {
      id: "n1",
      holders: [
        { id: "b1", kind: "bot", role: "answers", scope: "all" },
        { id: "d1", kind: "department", role: "answers", scope: "chosen", chats: ["c1@chat"], pick: "turns", members: ["b1", "b2"] },
      ],
      rules: [{ holder: "d1", from: ["c1@chat"] }, { holder: "b1", mentions: ["Sales"] }],
      groups: "mentioned",
      privateChats: ["p1@chat"],
      dailyLimit: 30,
    },
  ],
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-numbers-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("parseNumbersConfig", () => {
  it("keeps the order of holders and rules", () => {
    const parsed = parseNumbersConfig(JSON.stringify(sample()));
    expect(parsed).toEqual({ ok: true, config: sample() });
  });

  it("fills the defaults of groups, rules and daily limit", () => {
    const parsed = parseNumbersConfig(JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }] }] }));
    expect(parsed).toEqual({
      ok: true,
      config: { numbers: [{ id: "n1", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30 }] },
    });
  });

  it("keeps the name of a number, and reads a file from before numbers had one", () => {
    const config = sample();
    const named = { numbers: [{ ...config.numbers[0]!, name: "Corner shop" }] };
    expect(parseNumbersConfig(JSON.stringify(named))).toEqual({ ok: true, config: named });
    const parsed = parseNumbersConfig(JSON.stringify(config));
    expect(parsed.ok && parsed.config.numbers[0]).not.toHaveProperty("name");
  });

  it.each([
    ["wrong name", { numbers: [{ id: "n", name: " ", holders: [] }] }, "wrong name"],
    ["not json", "{", "valid JSON"],
    ["no list", "{}", "numbers list"],
    ["rule with an unknown holder", { numbers: [{ id: "n", holders: [], rules: [{ holder: "x", from: ["a"] }] }] }, "holder that the number does not have"],
    ["rule with from and mentions", { numbers: [{ id: "n", holders: [{ id: "b", kind: "bot", role: "answers", scope: "all" }], rules: [{ holder: "b", from: ["a"], mentions: ["a"] }] }] }, "not both"],
    ["bot with a pick", { numbers: [{ id: "n", holders: [{ id: "b", kind: "bot", role: "answers", scope: "all", pick: "free" }] }] }, "pick or members"],
    ["chats without chosen scope", { numbers: [{ id: "n", holders: [{ id: "b", kind: "bot", role: "answers", scope: "all", chats: ["a"] }] }] }, "scope is not chosen"],
    ["two holders with one id", { numbers: [{ id: "n", holders: [{ id: "b", kind: "bot", role: "answers", scope: "all" }, { id: "b", kind: "bot", role: "read", scope: "all" }] }] }, "one id"],
    ["two numbers with one id", { numbers: [{ id: "n", holders: [] }, { id: "n", holders: [] }] }, "one id"],
    ["wrong role", { numbers: [{ id: "n", holders: [{ id: "b", kind: "bot", role: "owner", scope: "all" }] }] }, "wrong role"],
    ["negative daily limit", { numbers: [{ id: "n", holders: [], dailyLimit: -1 }] }, "dailyLimit"],
  ])("rejects %s", (_name, input, message) => {
    const parsed = parseNumbersConfig(typeof input === "string" ? input : JSON.stringify(input));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(message);
  });
});

describe("openNumbersConfig", () => {
  it("reads a missing file as an empty list", () => {
    expect(openNumbersConfig(join(dir, "wa")).read()).toEqual({ numbers: [] });
  });

  it("writes mode 600 in a mode 700 folder and reads the records back", () => {
    const store = openNumbersConfig(join(dir, "wa"));
    store.write(sample());
    expect(store.read()).toEqual(sample());
    expect(store.number("n1")?.holders).toHaveLength(2);
    expect(store.number("missing")).toBeUndefined();
    if (process.platform !== "win32") {
      expect(statSync(store.file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "wa")).mode & 0o777).toBe(0o700);
    }
  });

  it("does not replace a bad file and throws on read", () => {
    const store = openNumbersConfig(dir);
    writeFileSync(store.file, "{ broken");
    expect(() => store.read()).toThrow(/wa\/numbers\.json/);
    expect(readFileSync(store.file, "utf8")).toBe("{ broken");
  });

  it("refuses to write records that the reader would refuse", () => {
    const store = openNumbersConfig(dir);
    const bad = sample();
    bad.numbers[0]!.rules.push({ holder: "gone", from: ["a"] });
    expect(() => store.write(bad)).toThrow(/holder/);
    expect(() => store.read()).not.toThrow();
  });

  it("answers keepPrivate from the file", () => {
    const store = openNumbersConfig(dir);
    store.write(sample());
    expect(store.keepPrivate("n1", "p1@chat")).toBe(true);
    expect(store.keepPrivate("n1", "c1@chat")).toBe(false);
    expect(store.keepPrivate("other", "p1@chat")).toBe(false);
  });
});
