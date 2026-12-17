const KEY = "palette.recent";
const LIMIT = 20;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The ids of the rows picked last, newest first. A missing or broken value reads as none. */
export function readRecentPicks(): string[] {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string").slice(0, LIMIT) : [];
  } catch {
    return [];
  }
}

/** Puts `id` first and keeps the last 20, on this device only. */
export function recordPalettePick(id: string): void {
  try {
    storage()?.setItem(KEY, JSON.stringify([id, ...readRecentPicks().filter((one) => one !== id)].slice(0, LIMIT)));
  } catch {
  }
}

const ASKED_KEY = "palette.lastAsked";

/** The bot that the Ask row sent to last, on this device, so the bot picker starts on it. */
export function readLastAsked(): string | null {
  try {
    return storage()?.getItem(ASKED_KEY) ?? null;
  } catch {
    return null;
  }
}

export function recordLastAsked(botId: string): void {
  try {
    storage()?.setItem(ASKED_KEY, botId);
  } catch {
  }
}
