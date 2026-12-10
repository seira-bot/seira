export const LAST_THREAD_KEY = "seira-last-thread";
export const LAST_THREAD_LIMIT = 200;

type Memory = Record<string, string>;

function read(): Memory {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(LAST_THREAD_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
  } catch {
    return {};
  }
}

/** The thread last on screen for a bot or a room on this device. */
export function lastThreadOf(ownerId: string): string | undefined {
  return read()[ownerId];
}

export function rememberLastThread(ownerId: string, threadId: string): void {
  if (!ownerId || !threadId) return;
  const memory = read();
  if (memory[ownerId] === threadId) return;
  // Object order is insertion order: deleting first moves the owner to the newest slot.
  delete memory[ownerId];
  memory[ownerId] = threadId;
  const owners = Object.keys(memory);
  for (const stale of owners.slice(0, Math.max(0, owners.length - LAST_THREAD_LIMIT))) delete memory[stale];
  try {
    globalThis.localStorage?.setItem(LAST_THREAD_KEY, JSON.stringify(memory));
  } catch {
  }
}
