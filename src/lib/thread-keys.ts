import { orderedThreadList } from "../../shared/wire";
import { openThread } from "@/state/thread-navigation";
import type { Action, AppState } from "@/state/store";

type KeyTask = {
  threadId: string; activity?: string; unread?: boolean; routineRunId?: unknown; archivedAt?: unknown;
  pinned?: boolean; lastThreadOrderAt?: number; createdAt?: number;
};
type KeyOwner = { id: string; threadId: string; switchingTo?: string; tasks?: KeyTask[] };

export type ThreadKey = { kind: "sibling" | "attention" | "history"; step: 1 | -1 };

type KeyEvent = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey">;

/** Alt with the arrows. Ctrl, ⌘ and AltGr (Ctrl+Alt) keep their own meaning. */
export function threadKey(event: KeyEvent): ThreadKey | null {
  if (!event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    return { kind: event.shiftKey ? "attention" : "sibling", step: event.key === "ArrowDown" ? 1 : -1 };
  }
  if (!event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    return { kind: "history", step: event.key === "ArrowRight" ? 1 : -1 };
  }
  return null;
}

const TEXT_INPUTS = new Set(["text", "search", "url", "email", "tel", "password", "number"]);

/** A field that holds text keeps the arrows: they move the caret there. An empty one gives them up. */
export function keepsArrowKeys(target: EventTarget | null): boolean {
  const el = target as (Partial<HTMLElement> & Partial<HTMLInputElement>) | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.closest?.("dialog, [role=dialog], [aria-keyshortcuts*='Alt+Arrow']")) return true;
  if (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_INPUTS.has(el.type ?? "text"))) return (el.value ?? "") !== "";
  return el.isContentEditable === true && (el.textContent ?? "") !== "";
}

const current = (owner: KeyOwner) => owner.switchingTo ?? owner.threadId;
const own = (owner: KeyOwner) => (owner.tasks ?? []).filter((task) => !task.routineRunId);

/** The thread before or after the one on screen, in the thread switcher's order, wrapping at the ends. */
export function siblingThread(owner: KeyOwner, step: 1 | -1): string | null {
  const here = current(owner);
  const list = orderedThreadList(own(owner).filter((task) => task.archivedAt === undefined || task.threadId === here));
  const index = list.findIndex((task) => task.threadId === here);
  if (list.length === 0 || (list.length === 1 && index === 0)) return null;
  const next = index === -1 ? (step > 0 ? 0 : list.length - 1) : (index + step + list.length) % list.length;
  return list[next]!.threadId;
}

const needsPerson = (task: KeyTask) => task.activity === "waiting-on-you" || (task.unread === true && task.archivedAt === undefined);

/** The previous or next thread that waits on the person or is unread, across owners in the order given. */
export function attentionThread(owners: readonly KeyOwner[], selectedId: string | null | undefined, step: 1 | -1): { botId: string; threadId: string } | null {
  const here = owners.find((owner) => owner.id === selectedId);
  const sequence = owners.flatMap((owner) => orderedThreadList(own(owner))
    .filter((task) => needsPerson(task) || (owner === here && task.threadId === current(owner)))
    .map((task) => ({ botId: owner.id, threadId: task.threadId })));
  const index = here ? sequence.findIndex((item) => item.botId === here.id && item.threadId === current(here)) : -1;
  const target = index === -1 ? (step > 0 ? sequence[0] : sequence.at(-1)) : sequence[(index + step + sequence.length) % sequence.length];
  return target && !(target.botId === here?.id && target.threadId === (here && current(here))) ? target : null;
}

/** The sidebar's own order of bots and rooms, read from its rows. */
export function shownOwnerIds(root: ParentNode | null | undefined): string[] {
  if (!root) return [];
  const rows = root.querySelectorAll<HTMLElement>("[data-sidebar-bot-row], [data-sidebar-group-row]");
  return [...new Set([...rows].map((row) => row.dataset.sidebarBotRow ?? row.dataset.sidebarGroupRow ?? "").filter(Boolean))];
}

export interface ThreadKeyEnv {
  /** The bots and rooms the sidebar lists on the side on screen, each with that side's threads only. */
  state: Pick<AppState, "bots" | "groups" | "selectedId">;
  dispatch: (action: Action) => void;
  showThreads: boolean;
  sidebar: ParentNode | null;
  history?: Pick<History, "back" | "forward">;
}

/** True when the key moved somewhere, so the caller keeps the browser from also acting on it. */
export function handleThreadKey(event: KeyboardEvent, env: ThreadKeyEnv): boolean {
  const key = threadKey(event);
  if (!key || event.defaultPrevented || event.isComposing || keepsArrowKeys(event.target)) return false;
  const { state, dispatch, showThreads } = env;
  if (key.kind === "history") {
    (env.history ?? window.history)[key.step > 0 ? "forward" : "back"]();
    return true;
  }
  const owners: KeyOwner[] = [...state.bots.filter((bot) => !bot.hidden), ...state.groups];
  if (key.kind === "sibling") {
    const owner = owners.find((candidate) => candidate.id === state.selectedId);
    const threadId = owner && siblingThread(owner, key.step);
    return Boolean(owner && threadId && openThread(dispatch, { botId: owner.id, threadId }, state, showThreads));
  }
  const rank = new Map(shownOwnerIds(env.sidebar).map((id, index) => [id, index]));
  const ordered = rank.size === 0 ? owners : owners.filter((owner) => rank.has(owner.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  const target = attentionThread(ordered, state.selectedId, key.step);
  return Boolean(target && openThread(dispatch, target, state, showThreads));
}
