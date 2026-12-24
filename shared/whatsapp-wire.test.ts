import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  encodeWaCommand,
  parseWaCommand,
  parseWaEvent,
  WA_MAX_FRAME_BYTES,
  WA_MAX_HISTORY_BATCH,
  WA_MAX_POLL_OPTIONS,
  WA_WIRE_VERSION,
  type WaMessage,
} from "./whatsapp-wire.ts";

const chat = "1555010001@s.whatsapp.net";
const message: WaMessage = { chat, id: "MSG1", sender: chat, from_me: false, at: 1_700_000_000_000, kind: "text", text: "hi" };

describe("WhatsApp wire commands", () => {
  it("accepts every command of the contract", () => {
    const frames = [
      { type: "link_qr", id: "r1", number: "n1" },
      { type: "link_code", id: "r2", number: "n1", phone: "15550100" },
      { type: "send", id: "r3", number: "n1", chat, text: "hello", quoted: "MSG1", quoted_sender: chat },
      { type: "send", id: "r3", number: "n1", chat, media: { path: "/data/wa/media/a", mime: "image/png" } },
      { type: "send", id: "r3", number: "n1", chat, text: "hello", message: "3EB0AB12" },
      { type: "revoke", id: "r4", number: "n1", chat, message: "MSG1" },
      { type: "typing", id: "r5", number: "n1", chat, state: "composing" },
      { type: "history_request", id: "r6", number: "n1", chat, before: "MSG1", before_at: 1_700_000_000_000, before_from_me: false, count: 50 },
      { type: "download", id: "r8", number: "n1", ref: "ab12", path: "/data/wa/media/a.part" },
      { type: "logout", id: "r7", number: "n1" },
      { type: "shutdown" },
      { type: "stored", number: "n1", event: "e1", outcome: "stored" },
      { type: "numbers", numbers: [] },
      { type: "numbers", numbers: ["n1", "n2"] },
    ];
    for (const frame of frames) expect(parseWaCommand(JSON.stringify(frame)).ok, JSON.stringify(frame)).toBe(true);
  });

  it("refuses unknown fields, unknown types and values out of bounds", () => {
    const bad = [
      { type: "link_qr", id: "r1", number: "n1", extra: 1 },
      { type: "nope" },
      { type: "link_qr", id: "bad id", number: "n1" },
      { type: "link_qr", id: "r1", number: "n".repeat(65) },
      { type: "link_code", id: "r2", number: "n1", phone: "+1555" },
      { type: "send", id: "r3", number: "n1", chat },
      { type: "send", id: "r3", number: "n1", chat: "not a jid", text: "x" },
      { type: "send", id: "r3", number: "n1", chat, text: "x".repeat(65_537) },
      { type: "history_request", id: "r6", number: "n1", chat, before: "MSG1", before_at: 1_700_000_000_000, before_from_me: false, count: 51 },
      { type: "history_request", id: "r6", number: "n1", chat, before: "MSG1", count: 5 },
      { type: "send", id: "r3", number: "n1", chat, text: "x", quoted: "MSG1" },
      { type: "send", id: "r3", number: "n1", chat, text: "x", quoted_sender: chat },
      { type: "send", id: "r3", number: "n1", chat, text: "x", message: "not an id" },
      { type: "download", id: "r8", number: "n1", ref: "", path: "/a" },
      { type: "download", id: "r8", number: "n1", ref: "a".repeat(2049), path: "/a" },
      { type: "download", id: "r8", number: "n1", ref: "ab12" },
      { type: "stored", number: "n1", event: "e1", outcome: "maybe" },
      { type: "shutdown", id: "r1" },
      // A list that says nothing must not read as a list without numbers.
      { type: "numbers" },
      { type: "numbers", numbers: null },
      { type: "numbers", numbers: "n1" },
      { type: "numbers", numbers: ["n1", "bad id"] },
    ];
    for (const frame of bad) expect(parseWaCommand(JSON.stringify(frame)).ok, JSON.stringify(frame)).toBe(false);
  });

  it("names the reason and never returns a part of the frame", () => {
    expect(parseWaCommand("{")).toEqual({ ok: false, error: "invalid_json" });
    expect(parseWaCommand("[]")).toEqual({ ok: false, error: "invalid_fields" });
    expect(parseWaCommand(" ".repeat(WA_MAX_FRAME_BYTES + 1))).toEqual({ ok: false, error: "too_large" });
  });

  it("writes one line with a newline and checks the command first", () => {
    const encoded = encodeWaCommand({ type: "shutdown" });
    expect(encoded).toEqual({ ok: true, line: '{"type":"shutdown"}\n' });
    expect(encodeWaCommand({ type: "link_qr", id: "bad id", number: "n1" })).toEqual({ ok: false, error: "invalid_fields" });
    const long = encodeWaCommand({ type: "send", id: "r", number: "n1", chat, text: "é".repeat(65_536) });
    expect(long.ok && long.line.endsWith("\n")).toBe(true);
  });
});

describe("WhatsApp wire events", () => {
  const reaction = { type: "reaction", number: "n1", eid: "e5", chat, message: "MSG1", sender: chat, emoji: "\u{1F44D}", at: 1_700_000_000_000 };
  const vote = { type: "poll_vote", number: "n1", eid: "e6", chat, poll: "MSG1", voter: chat, options: ["0".repeat(64)], at: 1_700_000_000_000 };

  it("accepts every event of the contract", () => {
    const frames = [
      { type: "hello", version: WA_WIRE_VERSION },
      { type: "result", id: "r1", number: "n1", ok: true, message: "MSG2" },
      { type: "result", id: "r1", number: "n1", ok: false, error: "rate_limited" },
      { type: "result", id: "r1", number: "n1", ok: false, error: "too_large" },
      { type: "qr", id: "r1", number: "n1", code: "qr-text", expires_in: 20 },
      { type: "pair_code", id: "r1", number: "n1", code: "ABCD-1234", expires_in: 60 },
      { type: "status", number: "n1", state: "connected", phone_offline_days: 11 },
      { type: "status", number: "n1", state: "paused", until: 1_700_000_000_000 },
      { type: "msg", number: "n1", eid: "e1", source: "live", message },
      { type: "msg", number: "n1", eid: "e5", source: "live", message: { ...message, sender_alt: "2555010001@lid" } },
      { type: "msg", number: "n1", eid: "e6", source: "live", message: { ...message, from_me: true, chat_alt: "2555010001@lid" } },
      { type: "receipt", number: "n1", chat, ids: ["MSG1"], status: "read", at: 1_700_000_000_000 },
      { type: "history", number: "n1", eid: "e2", id: "r6", messages: [message], last: true, progress: 0.5 },
      { type: "group", number: "n1", chat: "1555010002-1@g.us", kind: "group", title: "Team", members: [{ member: chat, role: "admin" }] },
      { type: "newsletter", number: "n1", eid: "e3", chat: "1555010003@newsletter", post: message, reactions: [{ emoji: "👍", count: 2 }] },
      { type: "call", number: "n1", eid: "e4", chat, id: "CALL1", at: 1_700_000_000_000, video: false, event: "missed" },
      reaction,
      { ...reaction, emoji: null },
      { ...reaction, sender_alt: "20000000002@lid" },
      { ...vote, voter_alt: "20000000002@lid" },
      vote,
      { ...vote, options: [] },
      { type: "outdated" },
      { type: "account", number: "n1", addresses: ["15550000001@s.whatsapp.net", "20000000001@lid"] },
    ];
    for (const frame of frames) expect(parseWaEvent(JSON.stringify(frame)).ok, JSON.stringify(frame)).toBe(true);
  });

  it("refuses an event that is not valid", () => {
    const bad = [
      { type: "hello", version: 2 },
      { type: "result", id: "r1", number: "n1", ok: true, error: "failed" },
      { type: "result", id: "r1", number: "n1", ok: false },
      { type: "qr", id: "r1", number: "n1", code: "", expires_in: 20 },
      { type: "status", number: "n1", state: "updating" },
      { type: "status", number: "n1", state: "connected", phone_offline_days: -1 },
      { type: "msg", number: "n1", eid: "e1", source: "live", message: { ...message, raw: "x" } },
      { type: "msg", number: "n1", source: "live", message },
      { type: "history", number: "n1", eid: "e2", messages: Array.from({ length: WA_MAX_HISTORY_BATCH + 1 }, () => message), last: false },
      // The child never tells the server which build to install.
      { type: "outdated", url: "https://example.invalid/seira-wa", sha256: "0".repeat(64) },
    ];
    for (const frame of bad) expect(parseWaEvent(JSON.stringify(frame)).ok, JSON.stringify(frame)).toBe(false);
  });

  it("refuses a reaction or a poll vote outside the contract", () => {
    const { emoji: _emoji, ...noEmoji } = reaction;
    const { eid: _eid, ...noEid } = vote;
    const hash = (digit: number) => digit.toString(16).padStart(64, "0");
    const bad = [
      { type: "account", number: "n1", addresses: [] },
      { type: "account", number: "n1", addresses: ["not an address"] },
      noEmoji,
      { ...reaction, emoji: "" },
      { ...reaction, emoji: "x".repeat(33) },
      { ...reaction, chat: "not a jid" },
      { ...reaction, message: "not an id" },
      { ...reaction, sender: "" },
      { ...reaction, sender_alt: "" },
      { ...vote, voter_alt: "" },
      { ...reaction, at: -1 },
      { ...reaction, text: "x" },
      noEid,
      { ...vote, options: ["Rice"] },
      { ...vote, options: [hash(1), hash(1)] },
      { ...vote, options: Array.from({ length: WA_MAX_POLL_OPTIONS + 1 }, (_, at) => hash(at)) },
      { ...vote, name: "Rice" },
    ];
    for (const frame of bad) expect(parseWaEvent(JSON.stringify(frame)).ok, JSON.stringify(frame)).toBe(false);
  });

  it("accepts what the native helper makes of WhatsApp events", () => {
    // `seira-wa/tests/normalize.rs` writes this file from the real types and fails when it is not up to date.
    const file = fileURLToPath(new URL("../seira-wa/tests/fixtures/events.jsonl", import.meta.url));
    const frames = readFileSync(file, "utf8").trimEnd().split("\n");
    const types = frames.map((frame) => {
      const parsed = parseWaEvent(frame);
      expect(parsed.ok, frame.slice(0, 200)).toBe(true);
      return parsed.ok ? parsed.value.type : "";
    });
    expect([...new Set(types)].sort()).toEqual(["account", "call", "group", "history", "msg", "newsletter", "outdated", "poll_vote", "reaction", "receipt", "status"]);
  });
});
