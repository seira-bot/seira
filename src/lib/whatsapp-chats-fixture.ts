import { useCallback, useState } from "react";

import { handedTo, unsentMessage, withoutQuiet, type WhatsAppChatHandler, type WhatsAppChatView, type WhatsAppMessageView } from "../../shared/whatsapp-chats";

const MINUTE = 60_000;
const NOW = Date.now();
const ago = (minutes: number) => NOW - minutes * MINUTE;

const service: WhatsAppChatHandler = { id: "h1", name: "Customer service", kind: "department" };
const rhea: WhatsAppChatHandler = { id: "h2", name: "Rhea", kind: "bot" };
const seira: WhatsAppChatHandler = { id: "h3", name: "Seira", kind: "bot" };
const kiri: WhatsAppChatHandler = { id: "h4", name: "Kiri", kind: "bot" };

/** Made-up chats for the preview. Nothing here is a real chat, a real person or a real number. */
export const WHATSAPP_CHATS_FIXTURE: readonly WhatsAppChatView[] = [
  { id: "c1", numberId: "n1", kind: "direct", name: "Ines", preview: "Is my order still on the way?", at: ago(4), unread: 2, waiting: true, private: false, handledBy: service },
  { id: "c2", numberId: "n1", kind: "direct", name: "Noor", preview: "Thanks, that works.", at: ago(38), unread: 0, waiting: false, private: false, handledBy: rhea, quietUntil: NOW + 22 * MINUTE },
  { id: "c3", numberId: "n1", kind: "direct", name: "Dana", at: ago(95), unread: 1, waiting: false, private: true },
  { id: "c4", numberId: "n1", kind: "group", name: "Neighbourhood buyers", preview: "Tomas: Who has the new price list?", at: ago(150), unread: 5, waiting: false, private: false, handledBy: service },
  { id: "c5", numberId: "n1", kind: "group", name: "Market square · News", preview: "Posted: stalls open at nine", at: ago(240), unread: 0, waiting: false, private: false, handledBy: seira, community: "Market square" },
  { id: "c6", numberId: "n1", kind: "group", name: "Market square · Stalls", preview: "Amira: I can take the corner spot", at: ago(300), unread: 3, waiting: true, private: false, handledBy: rhea, community: "Market square" },
  { id: "c7", numberId: "n1", kind: "channel", name: "Shop news", preview: "New arrivals this week", at: ago(60 * 26), unread: 0, waiting: false, private: false, handledBy: seira },
  { id: "c8", numberId: "n2", kind: "direct", name: "Pavel", preview: "Can you send the quote again?", at: ago(12), unread: 1, waiting: true, private: false, handledBy: kiri },
  { id: "c9", numberId: "n2", kind: "direct", name: "Leila", preview: "Great, see you Monday.", at: ago(60 * 5), unread: 0, waiting: false, private: false, handledBy: kiri },
  { id: "c10", numberId: "n3", kind: "direct", name: "Mum", at: ago(22), unread: 1, waiting: false, private: true },
  { id: "c11", numberId: "n3", kind: "direct", name: "Sami", at: ago(70), unread: 0, waiting: false, private: true },
  { id: "c12", numberId: "n3", kind: "group", name: "Family", at: ago(60 * 30), unread: 0, waiting: false, private: true },
  { id: "c13", numberId: "n3", kind: "direct", name: "Yuri", preview: "Booked for Friday.", at: ago(60 * 52), unread: 0, waiting: false, private: false, handledBy: seira },
];

/** Made-up messages for some of the chats above. */
const MESSAGES: Readonly<Record<string, readonly WhatsAppMessageView[]>> = {
  c1: [
    { id: "m1", side: "in", body: "text", text: "Hi, I ordered a blue lamp on Monday.", at: ago(30) },
    { id: "m2", side: "out", author: "Customer service", body: "text", text: "Hello Ines. I am checking your order now.", at: ago(28) },
    { id: "m3", side: "in", body: "text", text: "Is my order still on the way?", at: ago(5) },
    { id: "m4", side: "in", body: "text", text: "I need it before Friday.", at: ago(4) },
  ],
  c2: [
    { id: "m5", side: "in", body: "text", text: "Do you have this in green?", at: ago(60) },
    { id: "m6", side: "out", author: "Rhea", body: "text", text: "Yes, green is in stock.", at: ago(55) },
    { id: "m7", side: "in", body: "missedCall", at: ago(45) },
    { id: "m8", side: "in", body: "text", text: "Thanks, that works.", at: ago(38) },
  ],
  c4: [
    { id: "m9", side: "in", author: "Tomas", body: "text", text: "Who has the new price list?", at: ago(150) },
    { id: "m10", side: "in", author: "Amira", body: "viewOnce", at: ago(148) },
    { id: "m11", side: "in", author: "Tomas", body: "deleted", at: ago(147) },
    { id: "m12", side: "in", author: "Amira", body: "text", text: "@Rhea can you share it with the group?", mentions: ["Rhea"], at: ago(146) },
    { id: "m13", side: "out", author: "Rhea", body: "text", text: "Sure. I sent it to Tomas and Amira.", at: ago(145) },
  ],
  c8: [
    { id: "m14", side: "in", body: "text", text: "Can you send the quote again?", at: ago(12) },
  ],
};

export function whatsappMessagesFixture(chatId: string): readonly WhatsAppMessageView[] {
  return MESSAGES[chatId] ?? [];
}

export interface WhatsAppChatsControls {
  /** The chats of every number. The page shows the ones of the number that is open. */
  chats: readonly WhatsAppChatView[];
  /** The messages of one chat, oldest first. */
  messages: (chatId: string) => readonly WhatsAppMessageView[];
  /** Ends the quiet period of a chat: bots may answer it now. */
  letBotsAnswer: (chatId: string) => void;
  /** Gives a chat to another bot or department of the same number. */
  handTo: (chatId: string, handler: WhatsAppChatHandler) => void;
  /** Unsends one bot message for everyone. */
  unsend: (messageId: string) => void;
}

/** Fake chats for the preview: an action changes them only. They belong to made-up numbers, so a real number shows none. */
export function useWhatsAppChatsFixture(): WhatsAppChatsControls {
  const [chats, setChats] = useState<readonly WhatsAppChatView[]>(WHATSAPP_CHATS_FIXTURE);
  const [unsent, setUnsent] = useState<ReadonlySet<string>>(new Set());
  const letBotsAnswer = useCallback((chatId: string) => setChats((list) => withoutQuiet(list, chatId)), []);
  const handTo = useCallback((chatId: string, handler: WhatsAppChatHandler) => setChats((list) => handedTo(list, chatId, handler)), []);
  const unsend = useCallback((messageId: string) => setUnsent((ids) => new Set(ids).add(messageId)), []);
  const messages = useCallback(
    (chatId: string) => whatsappMessagesFixture(chatId).map((message) => (unsent.has(message.id) ? unsentMessage(message) : message)),
    [unsent],
  );
  return { chats, messages, letBotsAnswer, handTo, unsend };
}
