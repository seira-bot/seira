import type { AppFeature } from "./app-features.ts";

/** The catalog entries of the WhatsApp preview. */
export const WHATSAPP_FEATURES: readonly AppFeature[] = [
  {
    id: "whatsapp-agents",
    name: "WhatsApp Agents",
    place: "Bot settings → WhatsApp Agents. In Advanced, open Bot settings → Access.",
    does: "Shows the bot's WhatsApp connection status when the WhatsApp Agents preview is available. The owner can paste a key to connect, replace it, check the connection, send a test message, and remove the key with Undo.",
  },
  {
    id: "whatsapp-app",
    name: "WhatsApp",
    place: "Apps → All apps, the WhatsApp card, then Install, then Link a number (shown only while the WhatsApp preview is on and this computer can have WhatsApp)",
    does: "Lets an owner or admin install WhatsApp on This computer, with progress. If it fails, Try again shows, and Advanced adds Install from a file. Once installed, Link a number shows a QR code to scan or a code to type on the phone.",
  },
  {
    id: "whatsapp-link",
    name: "Link a WhatsApp number",
    place: "Apps → All apps, the WhatsApp card, then Link a number (shown only while the WhatsApp preview is on)",
    does: "The phone scans a QR code or takes an 8-character code. A second step asks for the name, who handles the number and Which chats. Cancel, or a code that runs out, leaves no number behind. A card then counts the older messages that come in.",
  },
  {
    id: "whatsapp-numbers",
    name: "WhatsApp numbers",
    place: "Apps → All apps, the WhatsApp card, then Numbers (shown only while the WhatsApp preview is on)",
    does: "Lists the linked numbers with their status. One number shows who handles it, In groups, Keep private and the daily limit for new chats. The ⋯ menu has Rename… and Remove number, with Undo. A signed out number has Link again.",
    releaseNotes: ["whatsappKeepsAssignments"],
  },
  {
    id: "whatsapp-holders",
    name: "Who handles a WhatsApp number",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Who handles it tab (shown only while the WhatsApp preview is on)",
    does: "Adds, changes or removes a bot or a department: the role (Answers chats, Can send, Can read), which chats, and for a department Whoever is free or Take turns. In groups and the daily limit for new chats are here too.",
  },
  {
    id: "whatsapp-rules",
    name: "Who answers first on WhatsApp, and the connection",
    place: "In Advanced: Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Who handles it tab (shown only while the WhatsApp preview is on)",
    does: "Who answers first is a list of rules by chat or by a name in the message, to add, change, move or remove. The last rule also gets the rest. Connection shows Linked as, Last seen, Storage and Downloaded files with Clear.",
  },
  {
    id: "whatsapp-keep-private",
    name: "Keep a WhatsApp chat private",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then Chats, then one chat (shown only while the WhatsApp preview is on)",
    does: "Keep private deletes what Seira saved of the chat, and bots can't open it. What a bot already read or wrote in its own chats stays, and so do backups. Turn off Keep private saves only the messages that come from then on.",
  },
  {
    id: "whatsapp-bot-number",
    name: "WhatsApp number of a bot",
    place: "Bot settings → the row with the name of the number (shown only while the WhatsApp preview is on). In Advanced, open Bot settings → Access.",
    does: "Each linked number that the bot handles has a row that says WhatsApp number and the bot's role: Answers chats, Can send or Can read. It also names the department that gives the number. The row opens the page of that number.",
  },
  {
    id: "whatsapp-activity",
    name: "WhatsApp activity",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Activity tab (shown only while the WhatsApp preview is on)",
    does: "Lists what bots did with one number, the newest first: a message sent, a message unsent, or a chat that a bot or you handed over, each with its time. It shows no words and no names of chats.",
  },
  {
    id: "whatsapp-chats",
    name: "WhatsApp chats",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then the Chats tab (shown only while the WhatsApp preview is on)",
    does: "Lists chats of one number, with chips All, Waiting for you, Groups and Channels. A row shows who handles it, what is unread, and a lock when private. A file opens on demand; says while downloading, if gone, or if WhatsApp is not connected.",
  },
  {
    id: "whatsapp-older-messages",
    name: "Older messages of a WhatsApp chat",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then Chats, then the top of one chat (Advanced, and only while the WhatsApp preview is on)",
    does: "Load older messages asks the phone for up to 50 messages from before the oldest one in Seira. The phone must be on and have internet. They start no bot and don't count as unread. A channel or a chat in Keep private has no button.",
  },
  {
    id: "whatsapp-chat-actions",
    name: "Answer, hand over or unsend in a WhatsApp chat",
    place: "Apps → All apps, the WhatsApp card, then Numbers, then a number, then Chats, then one chat (shown only while the WhatsApp preview is on)",
    does: "After you write from the phone, bots stay quiet in that chat for 30 minutes. A banner says until when, with Let bots answer now and Hand to… for another bot or department. Unsend deletes a bot message for everyone, for about two days.",
  },
  {
    id: "whatsapp-bot-tools",
    name: "Bots in WhatsApp",
    place: "Ask a bot that handles a WhatsApp number, in its own chat (only while the WhatsApp preview is on)",
    does: "A bot answers in the WhatsApp chats it handles, and there it reaches only that chat. When you ask in its own chat, it can also list, read and search its chats, send one message and hand a chat to another bot. New chats have a daily limit.",
    tools: ["whatsapp_reply", "whatsapp_send", "whatsapp_read", "whatsapp_handoff"],
  },
];
