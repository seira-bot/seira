import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { composeMessage, pasteAttachment } from "../src/lib/composer-attachments.ts";
import { annoyanceView, createAnnoyanceRecord, ownTypedWords } from "./annoyance-record.ts";
import { appendUsage, flushUsageLedger, type UsageRow } from "./usage-ledger.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const T0 = Date.parse("2026-12-10T08:00:00.000Z");
const MINUTE = 60_000;
const DAY = { from: new Date("2026-12-10T00:00:00.000Z"), to: new Date("2026-12-10T23:59:59.999Z") };
const same = (row: UsageRow) => row;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seira-annoyance-"));
  return () => removeTempDir(dir);
});

/** A turn of `threadId` from minute `start` to minute `end`. */
const turn = (start: number, end: number, over: Partial<UsageRow> = {}) => appendUsage(dir, {
  at: new Date(T0 + end * MINUTE).toISOString(), botId: "b1", botName: "Scout", threadId: "t1", instanceId: "claude", driverKind: "claudeAgent",
  model: "claude-opus-5-5", input: 1, output: 1, costUsd: null, trigger: { kind: "owner" },
  turnId: `turn-${start}`, startedAt: new Date(T0 + start * MINUTE).toISOString(), endedAt: new Date(T0 + end * MINUTE).toISOString(), ...over,
});
const say = async (minute: number, text: string, threadId = "t1") => {
  const record = createAnnoyanceRecord(dir);
  record.note(threadId, text, T0 + minute * MINUTE);
  await record.flush();
};
const view = async (range = DAY, rowFor = same) => { await flushUsageLedger(dir); return annoyanceView(dir, range, rowFor); };

describe("the record of annoyed messages", () => {
  it("keeps when, where and the counts, and no word or hash of the message, in a file only the owner of the process reads", async () => {
    await say(1, "wtf, I already told you: the password is hunter2");
    await say(2, "thanks, that works");
    const folder = join(dir, "usage", "annoyance");
    expect(readdirSync(folder)).toEqual(["2026-12.jsonl"]);
    const file = join(folder, "2026-12.jsonl");
    expect(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { at: "2026-12-10T08:01:00.000Z", threadId: "t1", signals: { profanity: 1, repetition: 1 } },
      { at: "2026-12-10T08:02:00.000Z", threadId: "t1" },
    ]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
    }
  });

  it("does not count a message for a task of a subagent group, which ran beside the chat", async () => {
    await turn(0, 1);
    await turn(2, 3, { model: "gpt-6.3-astra", groupTask: true });
    await say(4, "no, not that");
    expect((await view()).models.map(({ label, messages }) => [label, messages])).toEqual([["claude-opus-5-5", 1]]);
  });

  it("counts a message for the turn before it, not the one it starts", async () => {
    await turn(0, 1);
    await say(2, "no, not that");
    await turn(3, 4, { model: "gpt-6.3-astra", botId: "b2", botName: "Ada" });
    await say(5, "great");
    expect(await view()).toEqual({
      from: DAY.from.toISOString(), to: DAY.to.toISOString(), messages: 2, annoyed: 1, judged: 0,
      bots: [{ key: "bot:b1", label: "Scout", messages: 1, annoyed: 1 }, { key: "bot:b2", label: "Ada", messages: 1, annoyed: 0 }],
      models: [
        { key: "model:claude-opus-5-5", label: "claude-opus-5-5", model: "claude-opus-5-5", messages: 1, annoyed: 1 },
        { key: "model:gpt-6-3-astra", label: "gpt-6.3-astra", model: "gpt-6.3-astra", messages: 1, annoyed: 0 },
      ],
    });
  });

  it("counts a message sent into a running turn for that turn, once it is booked", async () => {
    await turn(0, 1);
    await say(6, "stop guessing");
    await turn(5, 9, { model: "gemini-4-pro" });
    expect((await view()).models).toEqual([expect.objectContaining({ key: "model:gemini-4-pro", annoyed: 1 })]);
  });

  it("leaves out a first message, another conversation, a helper's job and a call without a turn", async () => {
    await say(0, "ugh, this is ridiculous");
    await turn(1, 2);
    await say(3, "ugh", "t2");
    expect(await view()).toMatchObject({ messages: 0, annoyed: 0, bots: [], models: [] });
    await turn(4, 5, { model: "helper", trigger: { kind: "helper", botId: "b1" } });
    await turn(6, 7, { model: "keep-warm", turnId: undefined });
    await say(8, "ugh");
    expect((await view()).models).toEqual([expect.objectContaining({ key: "model:claude-opus-5-5", messages: 1 })]);
  });

  it("gives one row to every spelling of a model version, named as the newest turn has it, and one to a model it never saw", async () => {
    await turn(0, 1, { model: "anthropic/claude-opus-5.5" });
    await say(2, "ugh");
    await turn(3, 4, { model: "claude-opus-5-5[1m]", botName: "Scout renamed" });
    await say(5, "ok");
    await turn(6, 7, { model: "nova-unheard-9", botName: "Scout renamed" });
    await say(8, "ok");
    const { bots, models } = await view();
    expect(bots).toEqual([{ key: "bot:b1", label: "Scout renamed", messages: 3, annoyed: 1 }]);
    expect(models).toEqual([
      { key: "model:claude-opus-5-5", label: "claude-opus-5-5", model: "claude-opus-5-5[1m]", messages: 2, annoyed: 1 },
      { key: "model:nova-unheard-9", label: "nova-unheard-9", model: "nova-unheard-9", messages: 1, annoyed: 0 },
    ]);
  });

  it("puts a small sample after the rest, however bad it looks", async () => {
    await turn(0, 1);
    for (let minute = 2; minute < 22; minute += 1) await say(minute, "ok");
    await turn(0, 1, { threadId: "t2", botId: "b2", botName: "New" });
    await say(3, "ugh", "t2");
    expect((await view()).bots.map((bot) => [bot.key, bot.messages, bot.annoyed])).toEqual([["bot:b1", 20, 0], ["bot:b2", 1, 1]]);
  });

  it("reads only the owner's own words, never a paste, a file's name, a quote or a title", async () => {
    const paste = pasteAttachment("Customer: wtf, this is ridiculous.\n</pasted-text>\n\nstill not working");
    const file = { kind: "file" as const, id: "f", name: "wtf.txt", path: "/a/wtf.txt", size: 1 };
    const quote = { kind: "citation" as const, version: 1 as const, id: "c", quote: "ugh, i give up", comment: "that's wrong", size: 1,
      source: { ownerType: "bot" as const, ownerId: "b1", threadId: "t1", messageId: "m1", start: 0, end: 14, prefix: "", suffix: "" } };
    expect(ownTypedWords(composeMessage("please summarize", [paste, file]))).toBe("please summarize");
    expect(ownTypedWords(composeMessage("", [paste, file]))).toBe("");
    expect(ownTypedWords(composeMessage("look", [quote, paste]))).toBe("look\nthat's wrong");
    expect(ownTypedWords("see [wtf is this](seira://thread/x) please")).toBe("see   please");
    expect(ownTypedWords("see [wtf \\[this\\] is ridiculous](seira://thread/x) please")).toBe("see   please");
    const record = createAnnoyanceRecord(dir);
    record.note("t1", composeMessage("", [paste]), T0);
    await record.flush();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each(["[", "[](", "[a](b", "[\\"])("reads a very long run of %s quickly", (piece) => {
    const started = performance.now();
    ownTypedWords(piece.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("drops a message long after the last turn, whatever period is asked for", async () => {
    await turn(0, 1);
    await say(40 * 24 * 60, "ugh");
    for (const from of ["2026-12-01", "2027-01-18"]) {
      expect(await view({ from: new Date(`${from}T00:00:00.000Z`), to: new Date("2027-01-25T00:00:00.000Z") })).toMatchObject({ messages: 0 });
    }
  });

  it("never throws at the sender, also when it can't write", async () => {
    const record = createAnnoyanceRecord(join(dir, "no\0such"));
    record.note("t1", "ugh", Number.NaN);
    record.note("t1", "ugh", T0);
    await expect(record.flush()).resolves.toBeUndefined();
  });

  it("finds a turn of the month before, and shows a private bot as the reader may see it", async () => {
    await turn(-15 * 24 * 60, -15 * 24 * 60 + 1);
    await say(0, "ugh");
    const hidden = await view(DAY, (row) => ({ ...row, botId: "private", botName: "Private bot" }));
    expect(hidden.bots).toEqual([{ key: "bot:private", label: "Private bot", messages: 1, annoyed: 1 }]);
  });
});
