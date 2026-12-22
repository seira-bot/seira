import { describe, expect, it } from "vitest";
import { annoyanceSignals, type AnnoyanceSignal } from "./annoyance-signals.ts";

const NONE = { profanity: 0, exasperation: 0, correction: 0, repetition: 0, blame: 0 };

const found = (text: string) =>
  Object.entries(annoyanceSignals(text))
    .filter(([, count]) => count > 0)
    .map(([signal]) => signal);

const COUNTS: Record<AnnoyanceSignal, string[]> = {
  profanity: [
    "goblok",
    "tolol banget sih",
    "anjing lah",
    "Anjing!",
    "what the fuck",
    "this is bullshit",
    "damn it",
  ],
  exasperation: ["hadeh", "hadehhh", "capek deh", "kesel", "ugh", "Are you kidding me?", "I'm so frustrated"],
  correction: [
    "salah, yang saya minta tombol kiri",
    "salahhhh",
    "Oke. Salah, bukan tombol itu",
    "bukan itu maksud saya",
    "ngaco",
    "gak nyambung",
    "No, not that",
    "That’s not what I asked for",
    "Wrong file",
  ],
  repetition: [
    "kan udah dibilang",
    "kan sudah saya bilang pakai pnpm",
    "masih gak bisa",
    "error lagi",
    "berapa kali harus saya ulang",
    "I already told you to use pnpm",
    "it still doesn't work",
    "for the third time, use the left button",
  ],
  blame: [
    "kenapa malah dihapus",
    "kamu gak baca instruksi ya",
    "gimana sih",
    "siapa yang suruh ubah database",
    "you didn't read the instructions",
    "why did you delete that file",
    "you keep breaking the build",
  ],
};

const NEUTRAL = [
  "salah satu tombol tidak muncul",
  "perbaiki yang salah",
  "ini bukan bug",
  "coba lagi",
  "lanjut lagi",
  "masih",
  "masih dikerjakan ya",
  "jangan ubah file ini",
  "kenapa build lambat?",
  "gila keren",
  "anjir mantap",
  "bikin gambar anjing lucu",
  "kalau error lagi, kabari saya",
  "kalau masih gagal, pakai Node 24",
  "gimana sih cara pakainya?",
  "kamu salah satu bot terbaik",
  "try again",
  "No, thanks",
  "holy shit this is great",
  "fuck yeah",
  "if it fails again, retry twice",
  "I saw it for the first time today",
  "can you keep making these?",
  "why did you choose Postgres?",
  "fix the wrong label on the login page",
  "",
];

describe("annoyanceSignals", () => {
  for (const [signal, messages] of Object.entries(COUNTS))
    it.each(messages)(`counts ${signal} in %j`, (message) => {
      expect(found(message)).toContain(signal);
    });

  it.each(NEUTRAL)("stays silent on %j", (message) => {
    expect(annoyanceSignals(message)).toEqual(NONE);
  });

  it.each<[string, AnnoyanceSignal[]]>([
    ["ugh, masih gak bisa", ["exasperation", "repetition"]],
    ["wrong, kan udah dibilang pakai pnpm", ["correction", "repetition"]],
    ["that's not what I asked, gimana sih", ["correction", "blame"]],
    ["wtf kenapa malah dihapus", ["profanity", "blame"]],
  ])("reads both languages in %j", (message, signals) => {
    expect(found(message)).toEqual(signals);
  });

  it.each(["nggak", "ngga", "enggak", "gak", "ga", "tidak"])("accepts the spelling %j for not", (not) => {
    expect(found(`masih ${not} bisa`)).toEqual(["repetition"]);
    expect(found(`kamu ${not} baca`)).toEqual(["blame"]);
  });

  it.each(["sudah", "udah", "udh"])("accepts the spelling %j for already", (already) => {
    expect(found(`kan ${already} dibilang`)).toEqual(["repetition"]);
  });

  it.each(["kamu", "lu", "lo", "elu"])("accepts the spelling %j for you", (you) => {
    expect(found(`${you} gak baca`)).toEqual(["blame"]);
  });

  it("counts every occurrence", () => {
    expect(annoyanceSignals("error lagi error lagi").repetition).toBe(2);
  });

  it.each([
    "```\nerror lagi, goblok\n```",
    "~~~\nerror lagi\n~~~",
    "```\nerror lagi without a closing fence",
    "rename `error lagi` please",
    "see https://example.com/goblok/ngaco",
    "> kan udah dibilang\n  > masih gak bisa\r\nok",
  ])("ignores code, links and quoted lines in %j", (message) => {
    expect(annoyanceSignals(message)).toEqual(NONE);
  });

  it("still reads the prose around code, links and quotes", () => {
    expect(found("> old text\nerror lagi\n```\nstack\n```\nhttps://example.com ngaco")).toEqual([
      "correction",
      "repetition",
    ]);
  });

  it.each(["> ", "```", "`", "\n", " ", "masih ", "you ", "kalau ", "a"])(
    "stays fast on a long run of %j",
    (part) => {
      const started = performance.now();
      annoyanceSignals(part.repeat(100_000));
      expect(performance.now() - started).toBeLessThan(2_000);
    },
  );

  describe("known limits", () => {
    it.fails.each(["lama banget dah", "serius ini hasilnya?", "I expected better than this"])(
      "notices annoyance without a marker word in %j",
      (message) => {
        expect(found(message)).not.toEqual([]);
      },
    );

    it.fails.each(["cek kenapa CI masih error di main", "user bilang masih gagal login"])(
      "leaves out the report about something else in %j",
      (message) => {
        expect(annoyanceSignals(message)).toEqual(NONE);
      },
    );
  });
});
