import { expect, it } from "vitest";

import type { ChatStore } from "./chat-store.ts";
import { createWhatsAppSender, type SendInput } from "./send.ts";

function setup(sleep: (ms: number) => Promise<void>) {
  const sent: string[] = [];
  const outbox = { prepare: () => ({ ok: true }), settle: () => true } as unknown as ChatStore["outbox"];
  const sender = createWhatsAppSender({
    chats: { outbox, chat: () => undefined },
    driver: { request: async (command) => { if (command.type === "send") sent.push(command.text ?? ""); return { ok: true }; } },
    sleep,
  });
  const input = (chat: string, text: string): SendInput<string> => ({ numberId: "n1", chat, chatNow: () => chat, bot: "b1", text, self: "s@s.whatsapp.net", channel: false, dailyLimit: () => undefined, allowed: () => undefined });
  return { sender, sent, input };
}

it("keeps the order of one chat when the first message takes longer to type, and lets other chats go on", async () => {
  const typing: (() => void)[] = [];
  const { sender, sent, input } = setup((ms) => (ms > 1_000 ? new Promise((done) => void typing.push(done)) : Promise.resolve()));
  const long = "x".repeat(200);
  const first = sender.send(input("a", long)), second = sender.send(input("a", "short"));
  await sender.send(input("b", "elsewhere"));
  expect(sent).toEqual(["elsewhere"]);
  typing[0]!();
  await Promise.all([first, second]);
  expect(sent).toEqual(["elsewhere", long, "short"]);
});

it("goes on in a chat after a send that broke", async () => {
  const { sender, sent, input } = setup(async () => {});
  await expect(sender.send({ ...input("a", "one"), allowed: () => { throw new Error("broken"); } })).rejects.toThrow("broken");
  await sender.send(input("a", "two"));
  expect(sent).toEqual(["two"]);
});
