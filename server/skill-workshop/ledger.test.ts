import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLedger, type Snapshot, version } from "./ledger.ts";

let root: string;
const bot = "reporter";
const scheduled = new Set<string>();
const day = 86_400_000;
function skill(name: string, rule: string): Snapshot {
  const skillMd = "---\nname: " + name + "\ndescription: Write a weekly report.\n---\n\n## Procedure\n" + rule;
  return {
    name, skillMd, sha256: createHash("sha256").update(skillMd).digest("hex"), shared: false, enabled: true,
    references: [{ path: "references/example.md", content: "Include the vote." }],
  };
}

const report = skill("report", "List all decisions.");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ledger-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the skill ledger", () => {
  it("keeps locks and pins private to the bot after a restart", () => {
    const write = createLedger(root);
    write.setFlag(bot, report.name, "locked", true);
    write.setFlag(bot, report.name, "pinned", true);
    const read = createLedger(root);
    expect(read.locked(bot, report.name)).toBe(true);
    expect(read.locked("second", report.name)).toBe(false);
    expect(read.entries(bot, [report], scheduled)[0]).toMatchObject({ locked: true, pinned: true, findings: ["unknown"] });
    expect(() => read.snapshot(bot, report, true)).toThrow();
    read.setFlag(bot, report.name, "locked", false);
    expect(() => read.snapshot(bot, report, true)).toThrow();
    read.dropBot(bot);
    expect(readdirSync(root)).toEqual([]);
    expect(read.locked(bot, report.name)).toBe(false);
    read.dropBot(bot);
  });

  it("keeps a complete, bounded archive and lets a live skill take precedence", () => {
    const ledger = createLedger(root, () => 10);
    const id = ledger.snapshot(bot, report, true);
    const first = ledger.snapshot(bot, skill("report", "One."), false);
    for (let n = 0; n < 12; n++) ledger.snapshot(bot, skill("report", "Rule " + n), false);
    const restart = createLedger(root);
    const [item] = restart.entries(bot, [], scheduled);
    expect(item?.archived).toBe(true);
    expect(item?.history).toHaveLength(10);
    expect(item?.history.some((version) => version.id === id && version.archived)).toBe(true);
    expect(restart.get(bot, report.name, first)).toBeUndefined();
    expect(restart.get(bot, report.name, id)).toEqual(report);
    expect(restart.get("other", report.name, id)).toBeUndefined();
    const current = skill("report", "Use three points.");
    const live = restart.entries(bot, [current], scheduled);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ archived: false, sha256: current.sha256 });
    restart.clearArchive(bot, report.name);
    expect(restart.entries(bot, [], scheduled)).toEqual([]);
    expect(restart.get(bot, report.name, id)).toEqual(report);
    restart.dropSkill(bot, report.name);
    expect(restart.get(bot, report.name, id)).toBeUndefined();
  });

  it("refuses invalid or damaged content without erasing the last record", () => {
    const ledger = createLedger(root);
    expect(() => ledger.snapshot(bot, { ...report, skillMd: report.skillMd + "!" }, true)).toThrow();
    expect(() => ledger.snapshot(bot, { ...report, shared: true }, true)).toThrow();
    expect(() => ledger.snapshot(bot, { ...report, references: [{ path: "../bad", content: "text" }] }, true)).toThrow();
    ledger.setFlag(bot, "report", "locked", true);
    const file = join(root, readdirSync(root)[0]!);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, "{");
    expect(() => ledger.locked(bot, "report")).toThrow();
    expect(() => ledger.setFlag(bot, "report", "pinned", true)).toThrow();
    expect(readFileSync(file, "utf8")).toBe("{");
  });

  it("distinguishes unknown use, invocation, and independent evidence per revision", () => {
    let now = day;
    const ledger = createLedger(root, () => now);
    const status = () => ledger.entries(bot, [report], scheduled)[0]!;
    expect(status().findings).toEqual(["unknown"]);
    ledger.record(bot, report.name, version(report), "call", "invocation-a");
    expect(status()).toMatchObject({ calls: 1, passed: 0, failed: 0, lastUsed: now });
    ledger.record(bot, report.name, version(report), "passed", "invocation-a");
    expect(ledger.record(bot, report.name, version(report), "failed", "invocation-b")).toBe(false);
    ledger.record(bot, report.name, version(report), "call", "invocation-b");
    ledger.record(bot, report.name, version(report), "failed", "invocation-b");
    now += 31 * day;
    const restart = createLedger(root, () => now);
    restart.record(bot, report.name, version(report), "call", "invocation-a");
    restart.record(bot, report.name, version(report), "passed", "invocation-a");
    expect(status()).toMatchObject({ calls: 2, passed: 1, failed: 1, findings: ["unused"], lastUsed: day });
    const file = join(root, readdirSync(root)[0]!);
    expect(readFileSync(file, "utf8")).not.toContain("invocation-a");
    expect(restart.entries(bot, [report], new Set(["report"]))[0]?.findings).toEqual(["scheduled"]);
    const revision = skill("report", "Include every vote.");
    expect(restart.entries(bot, [revision], scheduled)[0]).toMatchObject({ calls: 0, passed: 0, failed: 0, findings: ["unknown"] });
    restart.setFlag(bot, report.name, "pinned", true);
    expect(status().findings).not.toContain("unused");
  });

  it("surfaces related skills without altering them", () => {
    const ledger = createLedger(root);
    const copy = skill("copy", "List all decisions.");
    const opposite = skill("opposite", "Never list all decisions.");
    const large = skill("large", "Keep a transcript.\n".repeat(1000));
    const entries = ledger.entries(bot, [report, copy, opposite, large], scheduled);
    expect(entries[0]?.findings).toContain("duplicate");
    expect(entries[0]?.findings).toContain("conflict");
    expect(entries[0]?.related).toContain("opposite");
    expect(entries[3]?.findings).toContain("oversized");
    expect(readdirSync(root)).toEqual([]);
  });
});
