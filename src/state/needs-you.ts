import { useEffect, useSyncExternalStore } from "react";
import type { NeedsYouItem } from "../../shared/today";
import type { ServerFrame } from "../../shared/wire";
import { listenLiveFrames } from "@/lib/live-events";
import { api } from "./api";
import { useInboxView } from "./inbox";

/** One read serves everything on screen that changed together. */
const GATHER_MS = 50;

let items: NeedsYouItem[] | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let sent = 0, shown = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const snapshot = () => items;

/** Tests and previews show a list of their own. */
export function setNeedsYou(next: NeedsYouItem[] | null): void {
  items = next;
  for (const listener of listeners) listener();
}

async function read(): Promise<void> {
  const seq = ++sent;
  const answer = await api<{ items?: NeedsYouItem[] }>("/api/needs-you", { background: true }).catch(() => null);
  if (!Array.isArray(answer?.items) || seq < shown) return;
  shown = seq;
  setNeedsYou(answer.items);
}

/** Reads the list again shortly, once for everything that changed together. */
function readSoon(): void {
  timer ??= setTimeout(() => { timer = null; void read(); }, GATHER_MS);
}

/** A todo and a routine run change what needs the person without a change to a bot, a group or a notification. */
const LIVE_KINDS: ReadonlySet<ServerFrame["kind"]> = new Set(["todos", "routine.run"]);

/** Keeps the list in step with the todos and the routine runs, for as long as the app is open. */
export function useNeedsYouLive(): void {
  useEffect(() => listenLiveFrames({ onFrame: (frame) => { if (LIVE_KINDS.has(frame.kind)) readSoon(); }, onMissedFrames: readSoon }), []);
}

/** The server's list of what needs this person, read again with the Inbox and whenever `changed` is a new value; null
 * until it is read. */
export function useNeedsYou(changed?: unknown): NeedsYouItem[] | null {
  const view = useInboxView();
  useEffect(readSoon, [view, changed]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
