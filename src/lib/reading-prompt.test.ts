import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import { LIVE_ROW, promptLine, promptOfRows, readingPrompt } from "./reading-prompt";

const message = (id: string, role: "user" | "bot", text = "", extra: Partial<Message> = {}): Message =>
  ({ id, role, kind: "text", text, at: 0, ...extra }) as Message;
const said = (text: string, extra: Partial<Message> = {}) => promptLine(message("m", "user", text, extra));

describe("the line for a message", () => {
  it("is the words as typed, on one line", () => {
    expect(said("Fix snake_case_name\n\n  in **2*3*4** <b>")).toEqual({ text: "Fix snake_case_name in **2*3*4** <b>" });
    const long = said("a".repeat(5000));
    expect(long && "text" in long && long.text.length).toBe(301);
  });

  it("names the one file of a message without words, and counts several", () => {
    const file = '<attached-file path="/data/a.pdf" name="Report.pdf" />';
    const image = '<attached-image path="/data/b.png" name="Chart.png" />';
    expect(said(file)).toEqual({ file: "Report.pdf" });
    expect(said(`${file}\n${image}`)).toEqual({ files: 2 });
    expect(said(`Compare these\n${file}`)).toEqual({ text: "Compare these" });
    expect(said("", { attachments: [{ kind: "audio" }] as unknown as Message["attachments"] })).toEqual({ files: 1 });
  });

  it("is the task of a webhook, without its wrappers", () => {
    expect(said("[AUTHENTICATED WEBHOOK TASK]\nCheck the deploy\n[/AUTHENTICATED WEBHOOK TASK]\n\n[UNTRUSTED WEBHOOK EVENT DATA]\nEvent: failed\n\n{}\n[/UNTRUSTED WEBHOOK EVENT DATA]")).toEqual({ text: "Check the deploy" });
  });

  it("is nothing for an empty message, a bot's answer or a request from another bot", () => {
    expect(said("  ")).toBeNull();
    expect(promptLine(message("b", "bot", "Done"))).toBeNull();
    expect(said("Check it", { peerAsk: { botId: "b2", name: "Nara" } })).toBeNull();
  });
});

describe("the message an answer belongs to", () => {
  const messages = [message("hi", "bot", "Hello"), message("u1", "user", "One"), message("b1", "bot", "A"), message("t1", "bot"), message("r", "user", "👍", { reaction: "👍" }), message("b2", "bot", "B"), message("u2", "user", "Two"), message("b3", "bot", "C")];
  const promptOf = promptOfRows(messages, new Set(["u1", "r", "u2"]), "bot");

  it("is the last thing the person wrote, and a reaction is not that", () => {
    expect(Object.fromEntries(promptOf)).toEqual({ u1: "u1", b1: "u1", t1: "u1", r: "u1", b2: "u1", u2: "u2", b3: "u2", [LIVE_ROW]: "u2" });
  });

  const nara = { botId: "b2", name: "Nara", color: "purple" } as Message["from"];
  it.each<[string, Partial<Message>]>([
    ["a routine's report", { automation: { routineId: "r1", name: "Nightly" } } as unknown as Partial<Message>],
    ["a line in the inbox", { inbox: { kind: "tell", from: { name: "Nara" } } } as unknown as Partial<Message>],
    ["a request from another bot", { from: nara, roomRequest: { id: "q", phase: "request" } }],
  ])("ends at %s, until an answer names the message or the person writes again", (_name, extra) => {
    const rows = [message("u1", "user", "One"), message("b1", "bot", "A"), message("x", "bot", "Not asked for", extra), message("b2", "bot", "Reply"), message("b3", "bot", "Late answer", { requestMessageId: "u1" })];
    expect(Object.fromEntries(promptOfRows(rows, new Set(["u1"]), "bot"))).toEqual({ u1: "u1", b1: "u1", b3: "u1" });
    const again = promptOfRows([...rows, message("u2", "user", "Two"), message("b4", "bot", "B")], new Set(["u1", "u2"]), "bot");
    expect([again.get("b4"), again.get(LIVE_ROW)]).toEqual(["u2", "u2"]);
  });

  it("goes on after the bot's own request to a teammate and the result that comes back", () => {
    const rows = [message("u1", "user", "One"), message("q", "bot", "Check it", { from: { ...nara!, botId: "bot" }, roomRequest: { id: "q", phase: "request" } }), message("a", "bot", "Checked", { from: nara, roomRequest: { id: "q", phase: "result" } })];
    expect(promptOfRows(rows, new Set(["u1"]), "bot").get("a")).toBe("u1");
  });

  const at = (line: number, bottoms: Record<string, number>) =>
    readingPrompt(Object.entries(bottoms).map(([id, bottom]) => ({ id, bottom })), promptOf, line);

  it("shows once the message has passed the line, and changes at the next one", () => {
    expect(at(40, { hi: 30, u1: 80, b1: 900 })).toBeNull();
    expect(at(40, { hi: -60, u1: 40, b1: 900 })).toBe("u1");
    expect(at(40, { b1: 10, b2: 41, u2: 100, b3: 900 })).toBe("u1");
    expect(at(40, { b1: 10, b2: 30, u2: 100, b3: 900 })).toBeNull();
    expect(at(40, { b2: -90, u2: 0, b3: 900 })).toBe("u2");
  });

  it("knows the message when its own row is not drawn, and stays away before the first one", () => {
    expect(at(40, { b1: 900 })).toBe("u1");
    expect(at(40, { hi: 900 })).toBeNull();
    expect(at(40, {})).toBeNull();
  });
});
