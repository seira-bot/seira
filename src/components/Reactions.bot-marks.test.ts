// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import type { Message } from "@/state/store";

vi.mock("@/state/store", async (original) => {
  const store = await original<typeof import("@/state/store")>();
  return { ...store, api: vi.fn(async () => ({})), useStore: () => ({ state: store.initialState, dispatch: vi.fn() }) };
});
const { setLocale } = await import("@/lib/i18n");
const { ReactionChips } = await import("./Reactions");

it("shows a bot's mark on a person's line as the bot's own chip, apart from people's reactions", async () => {
  setLocale("en");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const message: Message = { id: "m1", at: 1, role: "user", kind: "text", text: "Tidy the Spending tab", reactions: [
    { emoji: "👀", by: "user", at: 1 },
    { emoji: "🫡", by: "bot:b1", name: "Rex", botId: "b1", mark: "ready", at: 2 },
  ] };
  await act(async () => root.render(createElement(ReactionChips, { threadId: "t1", message, align: "end" })));
  const person = [...host.querySelectorAll("button")].map((chip) => chip.textContent);
  expect(person).toEqual(["👀"]);
  const mark = host.querySelector("[data-bot-mark]")!;
  expect(mark.getAttribute("data-bot-mark")).toBe("ready");
  expect(mark.getAttribute("aria-label")).toBe("Rex: Ready");
  expect(mark.getAttribute("title")).toBe("Rex · Taking it on");
  expect(mark.textContent).toBe("🫡Ready");
  await act(async () => root.unmount());
  host.remove();
});
