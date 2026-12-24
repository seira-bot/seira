import type { ChatStore } from "./chat-store.ts";
import type { WaNumber } from "./numbers-config.ts";

export type GiveChatDeps = {
  chats: Pick<ChatStore, "delivery">;
  /** Looks at every chat that has a message for a bot. */
  run(): void;
  ownAddresses(numberId: string): readonly string[] | undefined;
  now(): number;
};

/** Makes `bot` the one that has the chat. With `again` it gets the last message once more, because no bot answered it. */
export function giveChat({ chats, run, ownAddresses, now }: GiveChatDeps, number: WaNumber, chat: { address: string; kind: string }, bot: string, again: boolean): void {
  chats.delivery.setOwner(number.id, chat.address, bot, now());
  const onlyMentions = chat.kind === "group" && number.groups === "mentioned";
  if (again) chats.delivery.giveAgain(number.id, chat.address, onlyMentions ? ownAddresses(number.id) ?? [] : undefined);
  if (chats.delivery.due(number.id, chat.address).length > 0) run();
}
