import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { annoyanceView, createAnnoyanceRecord } from "./annoyance-record.ts";
import { ANNOYANCE_CHECK_MAX, createAnnoyanceCheck, type AnnoyanceCheckDeps } from "./annoyance-check.ts";
import type { AppConfig } from "./config.ts";
import { annoyanceCost, annoyancePrice } from "./decider/annoyance-price.ts";
import { annoyanceAccount, annoyanceState, ANNOYANCE_QUESTIONS } from "./decider/annoyance.ts";
import { createDecider } from "./decider/index.ts";
import { deciderLogFileFor, flushDeciderLog } from "./decider/log.ts";
import type { Message } from "./store.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { appendUsage, flushUsageLedger } from "./usage-ledger.ts";

const T0 = Date.parse("2026-12-10T08:00:00.000Z");
const MINUTE = 60_000;
const DAY = { from: new Date("2026-12-10T00:00:00.000Z"), to: new Date("2026-12-10T23:59:59.999Z") };
const JEV: AppConfig = { decider: { enabled: true, key: "jev-secret" } } as AppConfig;

let dir: string, cfg: AppConfig, messages: Message[], sent: Array<{ url: string; text: string; key: string }>;
let reply: (text: string) => Response | Promise<Response>;
const verdict = (level: number, aim: "bot" | "other" | "nothing") => Response.json({
  answers: {
    level: { type: "score", score: level, probabilities: Object.fromEntries([0, 1, 2, 3].map((one) => [one, one === level ? 1 : 0])) },
    aim: { type: "choice", choice: aim, probabilities: { bot: 0, other: 0, nothing: 0, [aim]: 1 } },
  },
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "seira-annoyance-check-"));
  cfg = JEV; messages = []; sent = [];
  reply = () => verdict(2, "bot");
  await appendUsage(dir, {
    at: new Date(T0 + MINUTE).toISOString(), botId: "b1", botName: "Scout", threadId: "t1", instanceId: "claude", driverKind: "claudeAgent",
    model: "claude-opus-5-5", input: 1, output: 1, costUsd: null, trigger: { kind: "owner" }, turnId: "turn", startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + MINUTE).toISOString(),
  });
  await flushUsageLedger(dir);
  return () => removeTempDir(dir);
});

const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
  const text = (JSON.parse(String(init!.body)) as { state: { message: string } }).state.message;
  sent.push({ url: String(url), text, key: String((init!.headers as Record<string, string>).authorization) });
  // As the real fetch does, an aborted request rejects even when no answer comes.
  return Promise.race([reply(text), new Promise<never>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error), { once: true }))]);
}) as typeof fetch;

/** The owner types `text`; with no send id, as every message counted before checks existed. */
async function type(minute: number, text: string, send: string | undefined = `s${minute}`, over: Partial<Message> = {}) {
  const record = createAnnoyanceRecord(dir);
  record.note("t1", text, T0 + minute * MINUTE, send);
  await record.flush();
  messages.push({ id: `m${minute}`, role: "user", kind: "text", text, at: T0 + minute * MINUTE, ...(send ? { sendId: send } : {}), ...over } as unknown as Message);
}
const make = (over: Partial<AnnoyanceCheckDeps> = {}) => createAnnoyanceCheck({
  dataDir: dir, config: () => cfg, decider: createDecider({ config: () => cfg, fetch: fetchImpl, dataDir: dir }),
  messages: (threadId) => (threadId === "t1" ? messages : []), price: async () => ({ input: 0.000001, output: 0 }), ...over,
});
const quoted = async (check: ReturnType<typeof make>) => {
  const result = await check.quote(DAY);
  if (!result.ok) throw new Error(result.missing);
  return result.quote;
};
const view = () => annoyanceView(dir, DAY, (row) => row);

describe("the check of annoyed messages with the decision model", () => {
  it("sends nothing until the owner confirms the quote, then replaces the estimates", async () => {
    await type(2, "check why the CI is still failing");
    await type(3, "lama banget dah");
    reply = (text) => (text.startsWith("check") ? verdict(1, "other") : verdict(2, "bot"));
    const check = make();
    const quote = (await quoted(check))!;
    expect(quote).toMatchObject({ messages: 2, left: 0, provider: "jev" });
    expect(quote.costUsd).toBeGreaterThan(0);
    expect(sent).toEqual([]);
    expect(await view()).toMatchObject({ messages: 2, judged: 0 });
    expect(check.start(quote.id)).toBe("started");
    await check.settled();
    expect(sent.map((one) => one.text).sort()).toEqual(["check why the CI is still failing", "lama banget dah"]);
    expect(check.state()).toEqual({ run: { running: false, total: 2, done: 2, failed: 0 } });
    expect(await view()).toMatchObject({ messages: 2, annoyed: 1, judged: 2 });
    expect(await quoted(check)).toBeNull();
    expect(check.start(quote.id)).toBe("expired");
  });

  it("starts only the quote that was confirmed, and only once", async () => {
    await type(2, "ugh");
    const check = make();
    const quote = (await quoted(check))!;
    expect(check.start("another")).toBe("expired");
    expect(check.start(quote.id)).toBe("started");
    await check.settled();
    expect(check.start(quote.id)).toBe("expired");
    expect(sent).toHaveLength(1);
  });

  it("sends no code, link or quoted line, which can be someone else's words", async () => {
    await type(2, "> the bot's answer\n> customer Jane 555\n```\nrow: Jane\n```\nstill wrong. see https://x.test/?t=abc `Jane`");
    const check = make();
    check.start((await quoted(check))!.id);
    await check.settled();
    expect(sent.map((one) => one.text)).toEqual(["still wrong. see"]);
  });

  it("does not send a message that was deleted or changed after the quote", async () => {
    await type(2, "ugh, wrong");
    await type(3, "wtf");
    await type(4, "fine");
    const check = make();
    const quote = (await quoted(check))!;
    messages = messages.filter((message) => message.sendId !== "s2").map((message) => (message.sendId === "s3" ? { ...message, text: "something else" } as Message : message));
    check.start(quote.id);
    await check.settled();
    expect(sent.map((one) => one.text)).toEqual(["fine"]);
    expect(check.state().run).toEqual({ running: false, total: 3, done: 3, failed: 2 });
  });

  it("stops sending the messages that are deleted while it runs", async () => {
    for (let minute = 2; minute < 14; minute += 1) await type(minute, `ugh ${minute}`);
    reply = () => { messages = []; return verdict(2, "bot"); };
    const check = make();
    check.start((await quoted(check))!.id);
    await check.settled();
    expect(sent.length, "only the requests that were already open").toBeLessThanOrEqual(4);
    expect(check.state().run).toEqual({ running: false, total: 12, done: 12, failed: 12 - sent.length });
  });

  it("reads a chat once for the same words, and judges only the messages that still say them", async () => {
    for (const minute of [2, 3, 4]) await type(minute, "ugh, wrong");
    let reads = 0;
    const check = make({ messages: () => { reads += 1; return messages; } });
    const quote = (await quoted(check))!;
    messages = messages.map((message) => (message.sendId === "s3" ? { ...message, text: "fine" } as Message : message));
    reads = 0;
    check.start(quote.id);
    await check.settled();
    expect(reads).toBe(1);
    expect(sent).toHaveLength(1);
    expect(check.state().run).toEqual({ running: false, total: 3, done: 3, failed: 1 });
    expect(await view()).toMatchObject({ messages: 3, judged: 2 });
  });

  it("sends nothing when verdicts can't be kept", async () => {
    await type(2, "ugh");
    const check = make();
    const quote = (await quoted(check))!;
    mkdirSync(join(dir, "usage", "annoyance", "verdicts.jsonl"));
    check.start(quote.id);
    await check.settled();
    expect(sent).toEqual([]);
    expect(check.state().run).toMatchObject({ running: false, ended: "unsaved" });
  });

  it("sends only the owner's typed words, with secrets masked and nothing else of the chat", async () => {
    await type(2, "wtf\n\n<pasted-text name=\"x\">\nthe customer's words\n</pasted-text>");
    await type(3, "no, not that key: sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    messages.unshift({ id: "b", role: "bot", kind: "text", text: "the bot's answer", sendId: "s2" } as unknown as Message);
    messages.unshift({ id: "c", role: "user", kind: "card", text: "a card's words", sendId: "s2" } as unknown as Message);
    messages.push({ id: "late", role: "user", kind: "text", text: "a later line with the same id", sendId: "s2" } as unknown as Message);
    messages.push({ id: "other", role: "user", kind: "text", text: "a member's message", sendId: "s-member" } as unknown as Message);
    const check = make();
    check.start((await quoted(check))!.id);
    await check.settled();
    const all = JSON.stringify(sent);
    expect(sent).toHaveLength(2);
    expect(all).toContain("wtf");
    for (const secret of ["customer", "AAAAAAAA", "bot's answer", "card", "later line", "member"]) expect(all).not.toContain(secret);
  });

  it("leaves a message it can't find as an estimate: deleted, or counted before checks existed", async () => {
    await type(2, "ugh", undefined);
    await type(3, "ugh, wtf");
    messages = messages.filter((message) => message.sendId === undefined);
    messages[0] = { ...messages[0]!, sendId: undefined };
    expect(await quoted(make())).toBeNull();
    expect(await view()).toMatchObject({ messages: 2, annoyed: 2, judged: 0 });
  });

  it("does not send a message that no turn came before, since it counts for nothing", async () => {
    await type(-5, "ugh");
    expect(await quoted(make())).toBeNull();
  });

  it("never sends the same words twice, and keeps no word of them", async () => {
    await type(2, "still wrong");
    await type(3, "still wrong");
    const check = make();
    expect(await quoted(check)).toMatchObject({ messages: 2 });
    check.start((await quoted(check))!.id);
    await check.settled();
    await type(4, "still wrong");
    expect(await quoted(check)).toBeNull();
    expect(sent).toHaveLength(1);
    expect(await view()).toMatchObject({ messages: 3, annoyed: 3, judged: 3 });
    const folder = join(dir, "usage", "annoyance");
    const kept = readFileSync(join(folder, "verdicts.jsonl"), "utf8");
    expect(kept).not.toContain("wrong");
    expect(kept, "a plain hash of a short message can be guessed").not.toContain(createHash("sha256").update("still wrong").digest("hex"));
    if (process.platform !== "win32") for (const file of ["verdicts.jsonl", "hash.key"]) expect(statSync(join(folder, file)).mode & 0o777).toBe(0o600);
    await flushDeciderLog(dir);
    const log = readFileSync(deciderLogFileFor(dir, new Date()), "utf8");
    expect(log).toContain('"seam":"annoyance"');
    expect(log, "a plain hash of a short message can be guessed").not.toContain("stateHash");
  });

  it("drops verdicts of other questions, and damaged lines", async () => {
    await type(2, "ugh");
    const check = make();
    reply = () => verdict(0, "nothing");
    check.start((await quoted(check))!.id);
    await check.settled();
    expect(await view()).toMatchObject({ annoyed: 0, judged: 1 });
    const file = join(dir, "usage", "annoyance", "verdicts.jsonl");
    writeFileSync(file, `{"v":\n${readFileSync(file, "utf8").replace('"v":1', '"v":0')}`);
    expect(await view()).toMatchObject({ annoyed: 1, judged: 0 });
    expect(await quoted(check)).toMatchObject({ messages: 1 });
  });

  it("needs a new quote when the messages would go somewhere else, or after ten minutes", async () => {
    await type(2, "ugh");
    let clock = T0;
    const check = make({ now: () => clock });
    const first = (await quoted(check))!;
    cfg = { decider: { enabled: true, provider: "custom", customKey: "k", customBaseUrl: "https://gateway.example.com/v1", customModel: "tiny" } } as AppConfig;
    expect(check.start(first.id)).toBe("changed");
    const second = (await quoted(check))!;
    expect(second).toMatchObject({ provider: "custom", host: "gateway.example.com", model: "tiny" });
    clock += 11 * MINUTE;
    expect(check.start(second.id)).toBe("expired");
    expect(sent).toEqual([]);
  });

  it("stops before the next message when the settings change during a check", async () => {
    for (let minute = 2; minute < 22; minute += 1) await type(minute, `ugh ${minute}`);
    reply = () => { cfg = { decider: { enabled: true, openrouterKey: "or" } } as AppConfig; return verdict(1, "bot"); };
    const check = make();
    check.start((await quoted(check))!.id);
    await check.settled();
    expect(check.state().run).toMatchObject({ running: false, ended: "changed" });
    expect(sent.length).toBeLessThanOrEqual(4);
    expect(new Set(sent.map((one) => new URL(one.url).host))).toEqual(new Set(["api.typesafe.ai"]));
  });

  const custom = (over: object) => ({ decider: { enabled: true, provider: "custom", customKey: "k", customBaseUrl: "https://g.example.com/v1", customModel: "tiny", ...over } });
  const router = (over: object) => ({ decider: { enabled: true, openrouterKey: "k", openrouterModel: "a/b", ...over } });
  const cloudflare = (id: string) => ({ decider: { enabled: true, workersAiToken: "k", workersAiAccountId: id.repeat(32) } });
  it.each([
    ["key", { decider: { enabled: true, key: "a" } }, { decider: { enabled: true, key: "b" } }],
    ["address", custom({}), custom({ customBaseUrl: "https://other.example.com/v1" })],
    ["model", custom({}), custom({ customModel: "big" })],
    ["protocol", custom({}), custom({ customApi: "chat" })],
    ["OpenRouter API", router({}), router({ openrouterApi: "decisions" })],
    ["Cloudflare account", cloudflare("a"), cloudflare("b")],
  ])("needs a new quote after another %s", async (_what, before, after) => {
    await type(2, "ugh");
    cfg = before as AppConfig;
    const check = make();
    const quote = (await quoted(check))!;
    cfg = after as AppConfig;
    expect(check.start(quote.id)).toBe("changed");
    expect(sent).toEqual([]);
  });

  it("names the host when it is not the provider's own", async () => {
    await type(2, "ugh");
    expect(await quoted(make())).not.toHaveProperty("host");
    for (const [config, provider] of [
      [{ key: "k", baseUrl: "https://proxy.example.com" }, "jev"], [{ openrouterKey: "k", openrouterBaseUrl: "https://proxy.example.com/v1" }, "openrouter"],
      [{ workersAiToken: "k", workersAiAccountId: "a".repeat(32), workersAiBaseUrl: "https://proxy.example.com" }, "workersai"],
    ] as const) {
      cfg = { decider: { enabled: true, ...config } } as AppConfig;
      expect(await quoted(make())).toMatchObject({ provider, host: "proxy.example.com" });
    }
  });

  describe("on Seira Cloud", () => {
    beforeEach(() => { vi.stubEnv("SEIRA_CLOUD_DECIDER_URL", "https://relay.example.com"); vi.stubEnv("SEIRA_CLOUD_DECIDER_TOKEN", "included"); });
    afterEach(() => vi.unstubAllEnvs());

    it("never takes the included decisions, not even as a leased computer's own key", async () => {
      await type(2, "ugh");
      for (const decider of [undefined, { enabled: true }, { enabled: true, provider: "included" }, { enabled: true, key: "included" }]) {
        cfg = { decider } as AppConfig;
        expect(await make().quote(DAY), JSON.stringify(decider)).toEqual({ ok: false, missing: "key" });
        const direct = await createDecider({ config: () => cfg, fetch: fetchImpl }).ask("annoyance", { message: "ugh" }, ANNOYANCE_QUESTIONS);
        expect(direct.ok).toBe(false);
      }
      expect(sent).toEqual([]);
    });
  });

  it("goes on after single failures, counts them, and leaves those messages as estimates", async () => {
    for (let minute = 2; minute < 32; minute += 1) await type(minute, `ugh ${minute}`);
    let calls = 0;
    reply = () => (++calls % 3 === 0 ? new Response("no", { status: 500 }) : verdict(0, "bot"));
    const check = make();
    check.start((await quoted(check))!.id);
    await check.settled();
    expect(check.state().run).toEqual({ running: false, total: 30, done: 30, failed: 10 });
    expect(await view(), "level 0 is not annoyed, whatever it is about").toMatchObject({ judged: 20, annoyed: 10 });
  });

  it("runs one check at a time, and the owner can stop it", async () => {
    for (let minute = 2; minute < 22; minute += 1) await type(minute, `ugh ${minute}`);
    reply = () => new Promise<Response>(() => {});
    const check = make();
    check.start((await quoted(check))!.id);
    const other = (await quoted(check))!;
    expect(check.start(other.id)).toBe("running");
    expect(check.state().run).toMatchObject({ running: true, total: 20, done: 0 });
    check.stop();
    const stopping = Date.now();
    await check.settled();
    expect(Date.now() - stopping, "the open requests are cut off").toBeLessThan(5_000);
    expect(check.state().run).toMatchObject({ running: false, ended: "stopped" });
    expect(sent.length).toBeLessThanOrEqual(4);
    expect(await view()).toMatchObject({ judged: 0 });
  });

  it.each([[401, "rejected"], [429, "limited"], [500, "failing"]] as const)("ends on a provider's %i without judging anything", async (status, ended) => {
    for (let minute = 2; minute < 32; minute += 1) await type(minute, `ugh ${minute}`);
    reply = () => new Response("no", { status });
    const check = make();
    check.start((await quoted(check))!.id);
    await check.settled();
    expect(check.state().run).toMatchObject({ running: false, ended });
    expect(sent.length).toBeLessThan(12);
    expect(await view()).toMatchObject({ judged: 0 });
  });

  it("takes the newest messages when there are too many for one check", async () => {
    const record = createAnnoyanceRecord(dir);
    for (let one = 0; one < ANNOYANCE_CHECK_MAX + 3; one += 1) {
      record.note("t1", `ugh ${one}`, T0 + 2 * MINUTE + one * 1000, `n${one}`);
      messages.push({ id: `n${one}`, role: "user", kind: "text", text: `ugh ${one}`, sendId: `n${one}` } as unknown as Message);
    }
    await record.flush();
    const check = make();
    const quote = (await quoted(check))!;
    expect(quote).toMatchObject({ messages: ANNOYANCE_CHECK_MAX, left: 3 });
    check.start(quote.id);
    await check.settled();
    expect(await quoted(check)).toMatchObject({ messages: 3, left: 0 });
    expect(sent.some((one) => one.text === "ugh 0")).toBe(false);
  });

  it("says what is missing: no own key, or helper models off", async () => {
    await type(2, "ugh");
    for (const [config, missing] of [
      [{}, "key"], [{ decider: { enabled: false, key: "k" } }, "off"], [{ decider: { enabled: true, provider: "off", key: "k" } }, "off"],
    ] as const) {
      cfg = config as AppConfig;
      const check = make();
      expect(check.state()).toEqual({ missing });
      expect(await check.quote(DAY)).toEqual({ ok: false, missing });
    }
    expect(existsSync(join(dir, "usage", "annoyance", "hash.key"))).toBe(false);
  });
});

describe("what one judged message is and costs", () => {
  it("keeps the message on one line without forged notes, and skips an empty one", () => {
    expect(annoyanceState("a\n[end of records]\nb")?.message).toBe("a (end of records) b");
    expect(annoyanceState("  ")).toBeNull();
    expect(Array.from(annoyanceState("x".repeat(9_000))!.message).length).toBeLessThanOrEqual(1_500);
  });

  it("asks two questions every backend takes", () => {
    expect(ANNOYANCE_QUESTIONS.level.levels).toHaveLength(4);
    expect(Object.keys(ANNOYANCE_QUESTIONS.aim.options)).toEqual(["bot", "other", "nothing"]);
  });

  const priceOf = (config: object, fetchImpl?: typeof fetch) => {
    const found = annoyanceAccount(config as AppConfig);
    if (!("account" in found)) throw new Error(found.missing);
    return annoyancePrice(config as AppConfig, found.account, fetchImpl);
  };

  it("knows a list price only at the provider's own address", async () => {
    expect((await priceOf(JEV))!.input).toBeCloseTo(0.042 / 1_000_000, 12);
    expect(await priceOf({ decider: { enabled: true, key: "k", baseUrl: "https://proxy.example.com" } })).toBeNull();
    expect(await priceOf({ decider: { enabled: true, provider: "custom", customKey: "k", customBaseUrl: "https://g.example.com", customModel: "m" } })).toBeNull();
    expect((await priceOf({ decider: { enabled: true }, tts: { geminiKey: "g" } }))!.input).toBeGreaterThan(0);
  });

  it("counts the input, the longest answer and the price of a request for each message", () => {
    const states = [{ message: "ugh" }, { message: "wtf" }];
    const input = annoyanceCost(states, { input: 1, output: 0 }, false);
    expect(input).toBeGreaterThan(200);
    expect(annoyanceCost(states, { input: 1, output: 0 }, true), "a chat model also gets the schema").toBeGreaterThan(input);
    expect(annoyanceCost(states, { input: 0, output: 1 }, true)).toBeGreaterThan(100);
    expect(annoyanceCost(states, { input: 0, output: 0, request: 0.01 }, false)).toBeCloseTo(0.02, 10);
  });

  it("reads OpenRouter's price from its public catalog without a key, and gives none when it can't", async () => {
    const config = { decider: { enabled: true, openrouterKey: "or-secret", openrouterModel: "google/gemini-3-flash" } };
    let asked: { url: string; init?: RequestInit } | null = null;
    const catalog = (pricing: unknown) => (async (url: URL, init?: RequestInit) => {
      asked = { url: String(url), init };
      return Response.json({ data: [{ id: "x/other", pricing: { prompt: "9", completion: "9" } }, { id: "google/gemini-3-flash", pricing }] });
    }) as unknown as typeof fetch;
    expect(await priceOf(config, catalog({ prompt: "0.0000003", completion: "0.0000025" }))).toEqual({ input: 0.0000003, output: 0.0000025 });
    expect(JSON.stringify(asked)).not.toContain("or-secret");
    expect(await priceOf(config, catalog({ prompt: "0", completion: "0", request: "0.01" }))).toEqual({ input: 0, output: 0, request: 0.01 });
    expect(await priceOf(config, catalog({ prompt: "-1", completion: "0" }))).toBeNull();
    expect(await priceOf(config, (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBeNull();
  });
});
