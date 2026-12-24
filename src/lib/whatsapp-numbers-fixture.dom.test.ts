// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import type { WhatsAppChatsControls } from "./whatsapp-chats";
import { useWhatsAppChatsFixture } from "./whatsapp-chats-fixture";
import { WHATSAPP_NUMBERS_FIXTURE } from "./whatsapp-numbers-fixture";

it("has made-up chats that match what the number page says about each made-up number", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let controls!: WhatsAppChatsControls;
  function Probe() {
    controls = useWhatsAppChatsFixture();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  for (const number of WHATSAPP_NUMBERS_FIXTURE) {
    expect(number.phone.startsWith("+1 555 0100")).toBe(true);
    const chats = controls.chats!.filter((chat) => chat.numberId === number.id);
    expect(chats.filter((chat) => chat.private)).toHaveLength(number.privateCount);
  }
  for (const chat of controls.chats!.filter((item) => item.private)) {
    expect(chat.preview).toBeUndefined();
    expect(chat.handledBy).toBeUndefined();
    expect(controls.messages(chat.id)).toEqual([]);
  }
  expect(new Set(controls.chats!.map((chat) => chat.id)).size).toBe(controls.chats!.length);
  expect(controls.chats!.every((chat) => WHATSAPP_NUMBERS_FIXTURE.some((number) => number.id === chat.numberId))).toBe(true);
  expect(controls.messages("c4")!.length).toBeGreaterThan(0);
  expect(controls.messages("missing")).toEqual([]);
  await act(async () => root.unmount());
});
