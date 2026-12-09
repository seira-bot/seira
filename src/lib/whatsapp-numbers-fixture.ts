import { useCallback, useEffect, useRef, useState } from "react";

import { WHATSAPP_CHATS_FIXTURE, whatsappMessagesFixture } from "./whatsapp-chats-fixture";
import { handedTo, unsentMessage, withoutQuiet, type WhatsAppChatHandler, type WhatsAppChatView, type WhatsAppMessageView } from "../../shared/whatsapp-chats";
import {
  renamedNumber,
  restoreNumber,
  withoutNumber,
  WHATSAPP_DEFAULT_DAILY_LIMIT,
  WHATSAPP_REMOVE_UNDO_S,
  type WhatsAppNumberView,
} from "../../shared/whatsapp-numbers";

/** Made-up numbers and names for the preview. Nothing here is a real number or a real person. */
export const WHATSAPP_NUMBERS_FIXTURE: readonly WhatsAppNumberView[] = [
  {
    id: "n1",
    name: "Shop support",
    phone: "+1 555 0100 101",
    status: { state: "connected" },
    holders: [
      { id: "h1", name: "Customer service", kind: "department", role: "answers", scope: "all", pick: "free" },
      { id: "h2", name: "Rhea", kind: "bot", role: "answers", scope: "chosen", chosenCount: 3 },
      { id: "h3", name: "Seira", kind: "bot", role: "read", scope: "all" },
    ],
    groups: "mentioned",
    privateCount: 1,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  },
  {
    id: "n2",
    name: "Sales",
    phone: "+1 555 0100 202",
    status: { state: "connected" },
    holders: [{ id: "h4", name: "Kiri", kind: "bot", role: "answers", scope: "all" }],
    groups: "mentioned",
    privateCount: 0,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  },
  {
    id: "n3",
    name: "Personal",
    phone: "+1 555 0100 303",
    status: { state: "connected", phoneOfflineDays: 11, unlinkInDays: 3 },
    holders: [{ id: "h5", name: "Seira", kind: "bot", role: "answers", scope: "new" }],
    groups: "never",
    privateCount: 3,
    dailyLimit: 10,
  },
  {
    id: "n4",
    name: "Warehouse",
    phone: "+1 555 0100 404",
    status: { state: "signed_out" },
    holders: [{ id: "h6", name: "Milo", kind: "bot", role: "send", scope: "chosen", chosenCount: 2 }],
    groups: "never",
    privateCount: 0,
    dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT,
  },
];

export interface WhatsAppNumbersControls {
  numbers: readonly WhatsAppNumberView[];
  /** The number removed in the last seconds, which Undo brings back. */
  removed: WhatsAppNumberView | null;
  /** The chats of every number. The page shows the ones of the number that is open. */
  chats: readonly WhatsAppChatView[];
  /** The messages of one chat, oldest first. */
  messages: (chatId: string) => readonly WhatsAppMessageView[];
  rename: (id: string, typed: string) => void;
  /** Puts a number the person just linked at the end of the list. A number that is there already is not added twice. */
  add: (number: WhatsAppNumberView) => void;
  /** Ends the quiet period of a chat: bots may answer it now. */
  letBotsAnswer: (chatId: string) => void;
  /** Gives a chat to another bot or department of the same number. */
  handTo: (chatId: string, handler: WhatsAppChatHandler) => void;
  /** Unsends one bot message for everyone. */
  unsend: (messageId: string) => void;
  remove: (id: string) => void;
  undoRemove: () => void;
}

/** A fake list of numbers for the preview: rename and remove change this list only. */
export function useWhatsAppNumbersFixture(): WhatsAppNumbersControls {
  const [numbers, setNumbers] = useState<readonly WhatsAppNumberView[]>(WHATSAPP_NUMBERS_FIXTURE);
  const [chats, setChats] = useState<readonly WhatsAppChatView[]>(WHATSAPP_CHATS_FIXTURE);
  const [unsent, setUnsent] = useState<ReadonlySet<string>>(new Set());
  const [removed, setRemoved] = useState<{ number: WhatsAppNumberView; index: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const rename = useCallback((id: string, typed: string) => {
    setNumbers((list) => list.map((number) => (number.id === id ? { ...number, name: renamedNumber(number.name, typed) } : number)));
  }, []);

  const add = useCallback((number: WhatsAppNumberView) => {
    setNumbers((list) => (list.some((item) => item.id === number.id) ? list : [...list, number]));
  }, []);

  const letBotsAnswer = useCallback((chatId: string) => setChats((list) => withoutQuiet(list, chatId)), []);
  const handTo = useCallback((chatId: string, handler: WhatsAppChatHandler) => setChats((list) => handedTo(list, chatId, handler)), []);
  const unsend = useCallback((messageId: string) => setUnsent((ids) => new Set(ids).add(messageId)), []);
  const messages = useCallback(
    (chatId: string) => whatsappMessagesFixture(chatId).map((message) => (unsent.has(message.id) ? unsentMessage(message) : message)),
    [unsent],
  );

  const remove = useCallback((id: string) => {
    const index = numbers.findIndex((number) => number.id === id);
    const number = numbers[index];
    if (!number) return;
    setNumbers(withoutNumber(numbers, id));
    setRemoved({ number, index });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setRemoved(null), WHATSAPP_REMOVE_UNDO_S * 1000);
  }, [numbers]);

  const undoRemove = useCallback(() => {
    if (!removed) return;
    clearTimeout(timer.current);
    setNumbers((list) => restoreNumber(list, removed.number, removed.index));
    setRemoved(null);
  }, [removed]);

  return { numbers, removed: removed?.number ?? null, chats, messages, rename, add, letBotsAnswer, handTo, unsend, remove, undoRemove };
}
