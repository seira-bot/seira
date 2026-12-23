import { AVATAR_PATH, feedText, HEX_COLOR } from "./glance-model.mjs";

/** The numbers of DESK_STRIP_LIMITS in shared/desk-strip.ts; desk-strip.node-test.mjs keeps the two equal. */
export const DESK_STRIP_LIMITS = Object.freeze({ bots: 40, name: 80, id: 128, label: 120 });
const LABEL_KEYS = ["strip", "hide", "working", "waiting", "unread"];
const STATES = new Set(["idle", "working", "waiting"]);

function validBot(raw) {
  if (!raw || typeof raw !== "object" || !STATES.has(raw.state) || typeof raw.unread !== "boolean") return null;
  const botId = feedText(raw.botId, DESK_STRIP_LIMITS.id), threadId = feedText(raw.threadId, DESK_STRIP_LIMITS.id), name = feedText(raw.name, DESK_STRIP_LIMITS.name);
  if (botId === null || threadId === null || name === null) return null;
  return {
    botId, threadId, name, state: raw.state, unread: raw.unread,
    avatarUrl: typeof raw.avatarUrl === "string" && AVATAR_PATH.test(raw.avatarUrl) ? raw.avatarUrl : null,
    color: typeof raw.color === "string" && HEX_COLOR.test(raw.color) ? raw.color : null,
  };
}

/** Security: only the fields named here pass, so a page cannot put a message above other apps by sending one along. */
export function validStripFeed(value) {
  if (!value || typeof value !== "object" || value.version !== 1) return null;
  if (!Array.isArray(value.bots) || value.bots.length > DESK_STRIP_LIMITS.bots || !value.labels || typeof value.labels !== "object") return null;
  const labels = {};
  for (const key of LABEL_KEYS) {
    const label = feedText(value.labels[key], DESK_STRIP_LIMITS.label);
    if (label === null) return null;
    labels[key] = label;
  }
  const bots = new Map();
  for (const raw of value.bots) {
    const bot = validBot(raw);
    if (!bot) return null;
    if (!bots.has(bot.botId)) bots.set(bot.botId, bot);
  }
  return { version: 1, bots: [...bots.values()], labels };
}
