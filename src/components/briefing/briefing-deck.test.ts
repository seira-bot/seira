import { describe, expect, it } from "vitest";
import type { BriefingCard } from "../../../shared/briefing";
import { cardsWith, cardsWithout, dragChoice, dragHint, dragTilt, formatDeckDay, keyChoice, mainPlan, MAX_TILT_DEG } from "./briefing-deck";

const card = (id: string, over: Partial<BriefingCard> = {}): BriefingCard => ({ id, kind: "email", title: id, text: "", swipe: "act", accept: "Draft a reply", ...over });

describe("the deck's drag", () => {
  it("runs the main action past 35% of the width to the right and Skip past it to the left", () => {
    expect(dragChoice(351, 1000)).toBe("main");
    expect(dragChoice(-351, 1000)).toBe("skip");
    expect(dragChoice(350, 1000)).toBeNull();
    expect(dragChoice(-350, 1000)).toBeNull();
    expect(dragChoice(0, 1000)).toBeNull();
  });

  it("does nothing for a card with no width", () => {
    expect(dragChoice(500, 0)).toBeNull();
    expect(dragHint(500, 0)).toBeNull();
    expect(dragTilt(500, 0)).toBe(0);
  });

  it("shows a hint once the drag means something, before it counts", () => {
    expect(dragHint(50, 1000)).toBeNull();
    expect(dragHint(150, 1000)).toBe("main");
    expect(dragHint(-150, 1000)).toBe("skip");
  });

  it("leans the card at most 6 degrees, either way", () => {
    expect(dragTilt(175, 1000)).toBeCloseTo(3, 5);
    expect(dragTilt(-175, 1000)).toBeCloseTo(-3, 5);
    expect(dragTilt(5000, 1000)).toBe(MAX_TILT_DEG);
    expect(dragTilt(-5000, 1000)).toBe(-MAX_TILT_DEG);
  });
});

describe("the deck's keys", () => {
  it("map Left to Skip, Down to Later and Right to the main action", () => {
    expect(keyChoice({ key: "ArrowLeft" })).toBe("skip");
    expect(keyChoice({ key: "ArrowDown" })).toBe("later");
    expect(keyChoice({ key: "ArrowRight" })).toBe("main");
    expect(keyChoice({ key: "ArrowUp" })).toBeNull();
    expect(keyChoice({ key: "Enter" })).toBeNull();
  });

  it("ignore a chord and an input method's keys", () => {
    expect(keyChoice({ key: "ArrowLeft", metaKey: true })).toBeNull();
    expect(keyChoice({ key: "ArrowRight", altKey: true })).toBeNull();
    expect(keyChoice({ key: "ArrowRight", isComposing: true })).toBeNull();
  });

  it("ignore a key held down so it moves one card only", () => {
    expect(keyChoice({ key: "ArrowLeft", repeat: true })).toBeNull();
    expect(keyChoice({ key: "ArrowLeft", repeat: false })).toBe("skip");
  });
});

describe("the deck's cards", () => {
  it("drop a card by id and put it back in its place", () => {
    const cards = [card("a"), card("b"), card("c")];
    const rest = cardsWithout(cards, "a");
    expect(rest.map((one) => one.id)).toEqual(["b", "c"]);
    expect(cardsWith(rest, cards[0]!, 0).map((one) => one.id)).toEqual(["a", "b", "c"]);
    expect(cardsWith(rest, cards[0]!, 99).map((one) => one.id)).toEqual(["b", "c", "a"]);
    expect(cardsWith(cards, cards[0]!, 0)).toHaveLength(3);
  });

  it("plan the main button: an act card accepts, an open card only opens", () => {
    expect(mainPlan(card("a"))).toEqual({ kind: "accept" });
    expect(mainPlan(card("q", { swipe: "open", accept: undefined, open: { botId: "chief", threadId: "t1" } }))).toEqual({ kind: "thread", botId: "chief", threadId: "t1" });
    expect(mainPlan(card("m", { swipe: "open", open: { url: "https://mail.example.com/x" } }))).toEqual({ kind: "url", url: "https://mail.example.com/x" });
  });

  it("never open a page that is not https, and have no button without a target", () => {
    expect(mainPlan(card("m", { swipe: "open", open: { url: "javascript:alert(1)" } }))).toEqual({ kind: "none" });
    expect(mainPlan(card("m", { swipe: "open", open: { url: "http://example.com" } }))).toEqual({ kind: "none" });
    expect(mainPlan(card("m", { swipe: "open" }))).toEqual({ kind: "none" });
  });

  it("write the deck's day in the person's calendar, not the device's zone", () => {
    expect(formatDeckDay("2026-12-03", "en-US")).toBe("Thursday, December 3");
    expect(formatDeckDay("not a day", "en-US")).toBe("");
  });
});
