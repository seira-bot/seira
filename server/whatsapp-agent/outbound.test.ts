import { describe, expect, it } from "vitest";

import { chunkText, createRateQueue, createTypingRefresher, outgoingMedia, toWhatsAppText, WHATSAPP_TEXT_MAX } from "./outbound.ts";

describe("toWhatsAppText", () => {
  it.each([
    ["**bold** and __bold__", "*bold* and *bold*"],
    ["*italic* and _italic_", "_italic_ and _italic_"],
    ["~~gone~~", "~gone~"],
    ["use `code` here", "use `code` here"],
    ["# Title\n### Deep", "*Title*\n*Deep*"],
    ["see [docs](https://example.com/a)", "see docs (https://example.com/a)"],
    ["before ![alt](pic.png) after", "before  after"],
    ["- one\n- two\n1. three", "- one\n- two\n1. three"],
    ["| a | b |\n|---|---|\n| 1 | 2 |", "a · b\n1 · 2"],
  ])("converts %j", (input, expected) => {
    expect(toWhatsAppText(input)).toBe(expected);
  });

  it("keeps code spans and blocks untouched", () => {
    expect(toWhatsAppText("`**x** # y`")).toBe("`**x** # y`");
    expect(toWhatsAppText("```ts\n**x**\n# y\n```")).toBe("```\n**x**\n# y\n```");
    expect(toWhatsAppText("**a**\n```\n**b**\n```\n**c**")).toBe("*a*\n```\n**b**\n```\n*c*");
  });
});

describe("chunkText", () => {
  it("splits a long text into parts of at most 4096 and keeps the content", () => {
    const text = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} ${"word ".repeat(10).trim()}.`).join("\n\n").padEnd(10_000, "x ");
    const parts = chunkText(text);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(WHATSAPP_TEXT_MAX);
      expect(part.trim()).not.toBe("");
    }
    expect(parts.join(" ").replace(/\s+/gu, "")).toBe(text.replace(/\s+/gu, ""));
  });

  it("prefers a paragraph boundary", () => {
    const a = "a".repeat(60);
    expect(chunkText(`${a}\n\n${"b".repeat(60)}`, 100)).toEqual([a, "b".repeat(60)]);
  });

  it("cuts a single long word hard", () => {
    const parts = chunkText("x".repeat(5000));
    expect(parts.map((part) => part.length)).toEqual([4096, 904]);
  });

  it("never splits a surrogate pair", () => {
    const parts = chunkText("\u{1F600}".repeat(5), 5);
    for (const part of parts) expect(part).toMatch(/^(?:\u{1F600})+$/u);
    expect(parts.join("")).toBe("\u{1F600}".repeat(5));
  });

  it("returns no empty parts", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("  \n\n ")).toEqual([]);
  });
});

describe("outgoingMedia", () => {
  const MB = 1_000_000;
  it("picks the kind by type and size", () => {
    expect(outgoingMedia("image/jpeg", 4 * MB)).toEqual({ kind: "image", mime: "image/jpeg" });
    expect(outgoingMedia("image/png", 1 * MB)?.kind).toBe("image");
    expect(outgoingMedia("image/jpeg", 6 * MB)?.kind).toBe("document");
    expect(outgoingMedia("image/webp", 1 * MB)?.kind).toBe("document");
    expect(outgoingMedia("video/mp4", 10 * MB)).toEqual({ kind: "video", mime: "video/mp4" });
    expect(outgoingMedia("audio/ogg", 1 * MB)?.kind).toBe("audio");
    expect(outgoingMedia("application/pdf", 17 * MB)).toBeNull();
    expect(outgoingMedia("application/pdf", 2 * MB)).toEqual({ kind: "document", mime: "application/pdf" });
    expect(outgoingMedia("application/zip", 1 * MB)).toEqual({ kind: "document", mime: "application/octet-stream" });
  });
});

describe("createRateQueue", () => {
  it("starts 12 jobs at once, then waits for the window, in order", async () => {
    let clock = 0;
    const slept: number[] = [];
    const started: number[] = [];
    const queue = createRateQueue({
      now: () => clock,
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    });
    await Promise.all(Array.from({ length: 20 }, (_, i) => queue.run(async () => { started.push(i); return clock; })));
    expect(started).toEqual(Array.from({ length: 20 }, (_, i) => i));
    const times: number[] = [];
    const queue2 = createRateQueue({ now: () => clock, sleep: async (ms) => { clock += ms; } });
    clock = 1000;
    await Promise.all(Array.from({ length: 20 }, () => queue2.run(async () => { times.push(clock); })));
    expect(times.slice(0, 12).every((time) => time === 1000)).toBe(true);
    expect(times[12]).toBe(61_000);
    expect(queue2.pending()).toBe(0);
  });

  it("keeps going after a failed job", async () => {
    const queue = createRateQueue();
    await expect(queue.run(async () => { throw new Error("no"); })).rejects.toThrow("no");
    await expect(queue.run(async () => 7)).resolves.toBe(7);
  });
});

describe("createTypingRefresher", () => {
  it("sends at once, then every 20 s, until stop", () => {
    const sent: string[] = [];
    const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
    const refresher = createTypingRefresher({
      send: async (id) => { sent.push(id); },
      setTimer: (run, ms) => { const timer = { run, ms, cleared: false }; timers.push(timer); return timer; },
      clearTimer: (timer) => { (timer as { cleared: boolean }).cleared = true; },
    });
    refresher.start("wamid.1");
    expect(sent).toEqual(["wamid.1"]);
    expect(timers[0]!.ms).toBe(20_000);
    timers[0]!.run();
    timers[0]!.run();
    expect(sent).toHaveLength(3);
    refresher.stop();
    expect(timers[0]!.cleared).toBe(true);
  });
});
