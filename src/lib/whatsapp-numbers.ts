import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import type { WhatsAppConnectionDetails, WhatsAppHolderChange, WhatsAppNumberChange, WhatsAppRuleChange } from "../../shared/whatsapp-number-settings";
import { numberViews, renamedNumber, WHATSAPP_REMOVE_UNDO_S, type WhatsAppNumberRecord, type WhatsAppNumberView } from "../../shared/whatsapp-numbers";

const NUMBERS = "/api/whatsapp/numbers";
export const WHATSAPP_NUMBERS_POLL_MS = 2_000;
const TIMEOUT_MS = 15_000;

/** Why there is no list, or what the person asked for and did not get. */
export type WhatsAppNumbersProblem = { kind: "list"; afterSave?: true } | { kind: "rename" | "remove"; name: string };

/** Why a bot or a department could not be saved. */
export type WhatsAppHolderProblem = "no_holder" | "taken" | "gone" | "no_chat" | "failed";
const HOLDER_PROBLEMS: ReadonlySet<unknown> = new Set(["no_holder", "taken", "gone", "no_chat"] satisfies WhatsAppHolderProblem[]);

/** Why a rule of who answers first could not be saved. */
export type WhatsAppRuleProblem = "no_holder" | "taken" | "gone" | "no_chat" | "full" | "failed";
const RULE_PROBLEMS: ReadonlySet<unknown> = new Set(["no_holder", "taken", "gone", "no_chat", "full"] satisfies WhatsAppRuleProblem[]);

export interface WhatsAppNumbersControls {
  /** Null until the list was read for the first time. */
  numbers: readonly WhatsAppNumberView[] | null;
  /** The number removed in the last seconds, which Undo brings back. */
  removed: { id: string; name: string } | null;
  problem: WhatsAppNumbersProblem | null;
  /** The name of a bot, or a plain word for one that is not there any more. */
  botName: (id: string) => string;
  rename: (id: string, typed: string) => void;
  remove: (id: string) => void;
  undoRemove: () => void;
  /** Changes a setting of a number. False when it could not be saved. */
  change: (id: string, change: WhatsAppNumberChange) => Promise<boolean>;
  /** Adds, changes or removes a bot or a department. Null when it was saved. */
  setHolder: (id: string, change: WhatsAppHolderChange) => Promise<WhatsAppHolderProblem | null>;
  /** Adds, changes, moves or removes a rule. Null when it was saved. */
  setRule: (id: string, change: WhatsAppRuleChange) => Promise<WhatsAppRuleProblem | null>;
}

interface Removals {
  /** Removed on the screen, and not on the server: Undo still works. */
  held: { id: string; name: string } | null;
  /** Not in the list any more. An id is never used again, so one that is removed can stay here. */
  hidden: ReadonlySet<string>;
  failed: string | null;
}

/**
 * The removals of this window. They outlive the page, because the person can close it while the Undo time runs.
 * Nothing is sent before that time ends. A window that closes or reloads in between forgets the removal, so the number stays.
 */
let removals: Removals = { held: null, hidden: new Set(), failed: null };
let undoTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function changeRemovals(next: Partial<Removals>): void {
  removals = { ...removals, ...next };
  for (const listener of listeners) listener();
}
const currentRemovals = () => removals;
const without = (id: string): ReadonlySet<string> => new Set([...removals.hidden].filter((other) => other !== id));

async function send(id: string, name: string): Promise<void> {
  try {
    await api(`${NUMBERS}/${id}`, { method: "DELETE", timeoutMs: TIMEOUT_MS });
  } catch (error) {
    // Another window removed it first.
    if (error instanceof ApiError && error.body?.code === "no_number") return;
    changeRemovals({ hidden: without(id), failed: name });
  }
}

/** Ends the Undo time of the number on the screen, and removes it on the server. */
function commit(): void {
  clearTimeout(undoTimer);
  const { held } = removals;
  if (!held) return;
  changeRemovals({ held: null });
  void send(held.id, held.name);
}

function hold(id: string, name: string): void {
  commit();
  changeRemovals({ held: { id, name }, hidden: new Set(removals.hidden).add(id), failed: null });
  undoTimer = setTimeout(commit, WHATSAPP_REMOVE_UNDO_S * 1000);
}

function undo(): void {
  clearTimeout(undoTimer);
  if (removals.held) changeRemovals({ held: null, hidden: without(removals.held.id) });
}

/** The numbers that were removed in this window, also while Undo can still bring one back. */
export const useRemovedWhatsAppNumbers = (): ReadonlySet<string> => useSyncExternalStore(subscribe, currentRemovals, currentRemovals).hidden;

const refused = (error: unknown): boolean => error instanceof ApiError && error.status >= 400 && error.status < 500;

/**
 * The linked numbers as the server has them. It reads them again and again while `open`, so each status is the real one.
 * With `glance` it also reads them while the page is closed: once, and again when the window gets the focus. A read of
 * that kind shows no problem, and a server that refuses it leaves no list.
 */
export function useWhatsAppNumbers(open: boolean, bots: readonly { id: string; name: string }[], glance = false): WhatsAppNumbersControls {
  const [records, setRecords] = useState<readonly WhatsAppNumberRecord[] | null>(null);
  const [problem, setProblem] = useState<WhatsAppNumbersProblem | null>(null);
  /** Names that the person typed and that no list has yet. */
  const [typedNames, setTypedNames] = useState<Readonly<Record<string, string>>>({});
  const { held, hidden, failed } = useSyncExternalStore(subscribe, currentRemovals, currentRemovals);
  /** Only the newest read may change the list. */
  const newest = useRef(0);
  const reading = useRef<Promise<boolean>>(Promise.resolve(false));

  const load = useCallback(async (background: boolean, quiet: boolean): Promise<boolean> => {
    const mine = (newest.current += 1);
    try {
      const answer = await api<{ numbers: WhatsAppNumberRecord[] }>(NUMBERS, { background, timeoutMs: TIMEOUT_MS });
      if (mine !== newest.current) return reading.current;
      setRecords(answer.numbers);
      setProblem((current) => (current?.kind === "list" ? null : current));
      return true;
    } catch (error) {
      if (mine !== newest.current) return reading.current;
      if (quiet) {
        if (refused(error)) setRecords(null);
        return false;
      }
      // The list on the screen stays. A person who has none learns why.
      setProblem((current) => current ?? { kind: "list" });
      return false;
    }
  }, []);

  /** Ends with the newest read. True when the list on the screen has its answer. */
  const read = useCallback((background: boolean, quiet = false): Promise<boolean> => (reading.current = load(background, quiet)), [load]);

  /** Shows what the server has after a change. When it is saved and cannot be shown, the page says so until a read works. */
  const readAfter = useCallback(async (saved: boolean): Promise<void> => {
    if ((await read(true)) || !saved || (await read(true))) return;
    setProblem((current) => (current === null || current.kind === "list" ? { kind: "list", afterSave: true } : current));
  }, [read]);

  useEffect(() => {
    if (!open) return undefined;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const follow = async (background: boolean) => {
      await read(background);
      if (!over) timer = setTimeout(() => void follow(true), WHATSAPP_NUMBERS_POLL_MS);
    };
    void follow(false);
    return () => {
      over = true;
      clearTimeout(timer);
      setProblem(null);
      if (removals.failed !== null) changeRemovals({ failed: null });
    };
  }, [open, read]);

  useEffect(() => {
    if (open || !glance) return undefined;
    const look = () => void read(true, true);
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [open, glance, read]);

  const numbers = useMemo(() => {
    if (records === null) return null;
    const named = records.filter(({ id }) => !hidden.has(id)).map((record) => (typedNames[record.id] === undefined ? record : { ...record, name: typedNames[record.id] }));
    return numberViews(named, bots, "WhatsApp", t("apps.whatsapp.numbers.holderGone"));
  }, [records, hidden, typedNames, bots]);

  const botName = useCallback((id: string) => bots.find((bot) => bot.id === id)?.name ?? t("apps.whatsapp.numbers.holderGone"), [bots]);

  const rename = useCallback((id: string, typed: string) => {
    const before = numbers?.find((number) => number.id === id)?.name;
    if (before === undefined) return;
    const name = renamedNumber(before, typed);
    if (name === before) return;
    setProblem(null);
    setTypedNames((names) => ({ ...names, [id]: name }));
    const forget = () => setTypedNames(({ [id]: current, ...others }) => (current === undefined || current === name ? others : { ...others, [id]: current }));
    void api(`${NUMBERS}/${id}`, { method: "PATCH", body: JSON.stringify({ name }), timeoutMs: TIMEOUT_MS })
      .then(() => read(true), () => setProblem({ kind: "rename", name: before }))
      .finally(forget);
  }, [numbers, read]);

  const remove = useCallback((id: string) => {
    const number = numbers?.find((one) => one.id === id);
    if (!number) return;
    setProblem(null);
    hold(id, number.name);
  }, [numbers]);

  // Each one reads the list again before it ends, so the page shows what the server has.
  const change = useCallback(async (id: string, what: WhatsAppNumberChange) => {
    let saved = true;
    try {
      await api(`${NUMBERS}/${id}`, { method: "PATCH", body: JSON.stringify(what), timeoutMs: TIMEOUT_MS });
    } catch {
      saved = false;
    }
    await readAfter(saved);
    return saved;
  }, [readAfter]);

  const setHolder = useCallback(async (id: string, what: WhatsAppHolderChange): Promise<WhatsAppHolderProblem | null> => {
    let problem: WhatsAppHolderProblem | null = null;
    try {
      await api(`${NUMBERS}/${id}/holders`, { method: "POST", body: JSON.stringify(what), timeoutMs: TIMEOUT_MS });
    } catch (error) {
      const code: unknown = error instanceof ApiError ? error.body?.code : undefined;
      // Another window removed it first.
      if (what.action !== "remove" || code !== "gone") problem = HOLDER_PROBLEMS.has(code) ? (code as WhatsAppHolderProblem) : "failed";
    }
    await readAfter(problem === null);
    return problem;
  }, [readAfter]);

  const setRule = useCallback(async (id: string, what: WhatsAppRuleChange): Promise<WhatsAppRuleProblem | null> => {
    let problem: WhatsAppRuleProblem | null = null;
    try {
      await api(`${NUMBERS}/${id}/rules`, { method: "POST", body: JSON.stringify(what), timeoutMs: TIMEOUT_MS });
    } catch (error) {
      const code: unknown = error instanceof ApiError ? error.body?.code : undefined;
      // Another window removed it first.
      if (what.action !== "remove" || code !== "gone") problem = RULE_PROBLEMS.has(code) ? (code as WhatsAppRuleProblem) : "failed";
    }
    await readAfter(problem === null);
    return problem;
  }, [readAfter]);

  const shown = failed === null ? problem : { kind: "remove" as const, name: failed };
  return { numbers, removed: held, problem: shown?.kind === "list" && !shown.afterSave && records !== null ? null : shown, botName, rename, remove, undoRemove: undo, change, setHolder, setRule };
}

/** Why downloaded files could not be cleared. */
export type WhatsAppConnectionProblem = "not_running" | "failed";

/** What the server knows about the connection of a number, read again when the status changes. Null until then. */
export function useWhatsAppConnection(numberId: string, state: string): {
  details: WhatsAppConnectionDetails | null;
  clear(): Promise<WhatsAppConnectionProblem | null>;
} {
  const [details, setDetails] = useState<WhatsAppConnectionDetails | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    api<WhatsAppConnectionDetails>(`${NUMBERS}/${numberId}/connection`, { signal: stop.signal, timeoutMs: TIMEOUT_MS }).then(
      (answer) => { if (!stop.signal.aborted) setDetails(answer); },
      // A detail that nobody knows is left out.
      () => {},
    );
    return () => stop.abort();
  }, [numberId, state, version]);
  const clear = useCallback(async (): Promise<WhatsAppConnectionProblem | null> => {
    try {
      await api(`${NUMBERS}/${numberId}/media`, { method: "DELETE", timeoutMs: TIMEOUT_MS });
    } catch (error) {
      const code = error instanceof ApiError ? error.body?.code : undefined;
      return code === "not_running" ? "not_running" : "failed";
    } finally {
      setVersion((now) => now + 1);
    }
    return null;
  }, [numberId]);
  return { details, clear };
}
