import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, ApiError } from "@/state/api";
import {
  formatLinkCode,
  linkSecondsLeft,
  normalizeLinkPhone,
  type WhatsAppLinkEnd,
  type WhatsAppLinkMethod,
  type WhatsAppLinkRequest,
  type WhatsAppLinkStarted,
  type WhatsAppLinkView,
} from "../../shared/whatsapp-link";
import {
  initialLinkSetup,
  linkSetupReady,
  numberFromSetup,
  numberSetupOf,
  type WhatsAppLinkSetup,
  type WhatsAppSetupBot,
  type WhatsAppSetupDepartment,
} from "../../shared/whatsapp-link-setup";
import type { WhatsAppNumberView } from "../../shared/whatsapp-numbers";

const LINKS = "/api/whatsapp/links";
export const WHATSAPP_LINK_POLL_MS = 1_000;
const TICK_MS = 1_000;
const TIMEOUT_MS = 15_000;

/** The dialog first asks the person to link the phone, then who handles the number. */
export type WhatsAppLinkStage = "link" | "who";

/** Why there is no code and none is coming. */
export type WhatsAppLinkProblem = WhatsAppLinkEnd | "busy" | "not_running" | "not_available_here";

/** Why the last step was not saved. `gone`: the bot or the department is not there any more. */
export type WhatsAppSaveProblem = "gone" | "failed";

export interface WhatsAppLinkControls {
  method: WhatsAppLinkMethod;
  setMethod: (method: WhatsAppLinkMethod) => void;
  /** The QR code to show now, or null while there is none. */
  qr: { value: string; secondsLeft: number } | null;
  phone: string;
  setPhone: (value: string) => void;
  phoneInvalid: boolean;
  code: string | null;
  getCode: () => void;
  /** A code of the chosen method is on its way, or WhatsApp is finishing. */
  waiting: boolean;
  /** What went wrong with the chosen method. */
  problem: WhatsAppLinkProblem | null;
  /** For `already_linked`: the name of the number that has this phone. */
  problemName: string | undefined;
  /** The number was linked again, so nothing is left to choose. */
  linkedAgain: boolean;
  /** Asks for a new QR code after a problem. */
  newQr: () => void;
  stage: WhatsAppLinkStage;
  /** The phone number that was linked, or empty while WhatsApp did not tell it. */
  linkedPhone: string;
  setup: WhatsAppLinkSetup;
  bots: readonly WhatsAppSetupBot[];
  departments: readonly WhatsAppSetupDepartment[];
  changeSetup: (patch: Partial<WhatsAppLinkSetup>) => void;
  setupReady: boolean;
  saving: boolean;
  saveProblem: WhatsAppSaveProblem | null;
  /**
   * Saves the step and gives the linked number as the number page shows it, or null when it was not saved. With
   * `withoutHolders` the person left without choosing: the number is linked, so it stays, and nobody handles it yet.
   */
  finish: (withoutHolders?: boolean) => Promise<WhatsAppNumberView | null>;
}

/** The bots of this Seira that can handle a number. */
export function whatsappSetupBots(bots: readonly { id: string; name: string; movedTo?: unknown }[]): WhatsAppSetupBot[] {
  return bots.filter((bot) => !bot.movedTo).map(({ id, name }) => ({ id, name }));
}

/** The departments with at least one bot that can handle a number. A department is known by its name. */
export function whatsappSetupDepartments(bots: readonly { name: string; section?: string; movedTo?: unknown }[], sections: readonly string[]): WhatsAppSetupDepartment[] {
  return sections
    .map((name) => ({ id: name, name, members: bots.filter((bot) => !bot.movedTo && bot.section?.trim() === name).map((bot) => bot.name) }))
    .filter(({ members }) => members.length > 0);
}

const PROBLEMS: ReadonlySet<unknown> = new Set(["busy", "not_running", "not_available_here"] satisfies WhatsAppLinkProblem[]);
const codeOf = (error: unknown): unknown => (error instanceof ApiError ? error.body?.code : undefined);
const problemOf = (error: unknown): WhatsAppLinkProblem => (PROBLEMS.has(codeOf(error)) ? (codeOf(error) as WhatsAppLinkProblem) : "failed");
const refused = (error: unknown): boolean => error instanceof ApiError && error.status >= 400 && error.status < 500;

/** One link that the dialog asked for. Only the newest one may change what is on the screen. */
interface Attempt {
  id?: string;
  over: boolean;
  linked: boolean;
}

type Shown = { method: WhatsAppLinkMethod; view: WhatsAppLinkView; expiresAt: number };

/**
 * Links a number while `open`: a new one, or the signed out one with the id `again`.
 * A QR code or a pairing code is only in the memory of this hook, and gone when it closes.
 */
export function useWhatsAppLink(open: boolean, bots: readonly WhatsAppSetupBot[], departments: readonly WhatsAppSetupDepartment[], again?: string): WhatsAppLinkControls {
  const [method, setMethodState] = useState<WhatsAppLinkMethod>("qr");
  const [shown, setShown] = useState<Shown | null>(null);
  const [trouble, setTrouble] = useState<{ method: WhatsAppLinkMethod; problem: WhatsAppLinkProblem; name?: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [phone, setPhoneState] = useState("");
  const [phoneInvalid, setPhoneInvalid] = useState(false);
  const [setup, setSetup] = useState<WhatsAppLinkSetup>(() => initialLinkSetup("", bots, departments));
  const [saving, setSaving] = useState(false);
  const [saveProblem, setSaveProblem] = useState<WhatsAppSaveProblem | null>(null);
  const attempt = useRef<Attempt | null>(null);
  /** Starts go out one after another: the server keeps the newest link of a person, so the last one must be the last. */
  const queue = useRef<Promise<void>>(Promise.resolve());

  const cancel = useCallback((id: string) => {
    void api(`${LINKS}/${id}`, { method: "DELETE", keepalive: true }).catch(() => {});
  }, []);

  /** Ends the link on the screen. A number that is linked stays. */
  const drop = useCallback(() => {
    const old = attempt.current;
    attempt.current = null;
    setShown(null);
    setTrouble(null);
    if (!old) return;
    old.over = true;
    if (old.id !== undefined && !old.linked) cancel(old.id);
  }, [cancel]);

  const begin = useCallback((request: WhatsAppLinkRequest) => {
    drop();
    const mine: Attempt = { over: false, linked: false };
    attempt.current = mine;
    setShown({ method: request.method, view: { phase: "waiting" }, expiresAt: 0 });
    const fail = (problem: WhatsAppLinkProblem, name?: string) => {
      mine.over = true;
      setShown(null);
      setTrouble({ method: request.method, problem, ...(name === undefined ? {} : { name }) });
    };
    const show = (view: WhatsAppLinkView) => {
      if (view.phase === "ended") return fail(view.reason, view.name);
      if (view.phase === "linked") mine.linked = true;
      const at = Date.now();
      setNow(at);
      setShown({ method: request.method, view, expiresAt: view.phase === "code" ? at + view.expiresInMs : 0 });
    };
    const follow = async (id: string) => {
      while (!mine.over) {
        await new Promise((done) => setTimeout(done, WHATSAPP_LINK_POLL_MS));
        if (mine.over) return;
        try {
          const view = await api<WhatsAppLinkView>(`${LINKS}/${id}`, { timeoutMs: TIMEOUT_MS });
          if (mine.over) return;
          show(view);
          if (view.phase === "linked" && view.phone !== undefined) return;
        } catch (error) {
          if (mine.over) return;
          // A linked number is safe on the server, so its last step goes on without the phone number.
          if (refused(error)) return mine.linked ? undefined : fail("failed");
        }
      }
    };
    queue.current = queue.current.then(async () => {
      if (mine.over) return;
      try {
        const { id, ...view } = await api<WhatsAppLinkStarted>(LINKS, { method: "POST", body: JSON.stringify({ ...request, ...(again === undefined ? {} : { number: again }) }), timeoutMs: TIMEOUT_MS });
        mine.id = id;
        if (mine.over) return cancel(id);
        show(view as WhatsAppLinkView);
        void follow(id);
      } catch (error) {
        if (!mine.over) fail(problemOf(error));
      }
    });
  }, [again, cancel, drop]);

  const choices = useRef({ bots, departments });
  choices.current = { bots, departments };
  useEffect(() => {
    if (!open) return undefined;
    setMethodState("qr");
    setPhoneState("");
    setPhoneInvalid(false);
    setSaving(false);
    setSaveProblem(null);
    setSetup(initialLinkSetup("", choices.current.bots, choices.current.departments));
    begin({ method: "qr" });
    const leave = () => {
      if (attempt.current?.linked) return;
      drop();
      // The browser can show this page again as it was.
      setTrouble({ method: "qr", problem: "failed" });
    };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      drop();
    };
  }, [open, begin, drop]);

  const view = shown?.view;
  const showsCode = view?.phase === "code";
  useEffect(() => {
    if (!showsCode) return undefined;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [showsCode]);

  const newQr = useCallback(() => begin({ method: "qr" }), [begin]);

  const setMethod = useCallback((next: WhatsAppLinkMethod) => {
    setMethodState(next);
    if (next === "qr" && shown?.method !== "qr") begin({ method: "qr" });
  }, [begin, shown?.method]);

  const setPhone = useCallback((value: string) => {
    setPhoneState(value);
    setPhoneInvalid(false);
    // A code works for the phone number that it was made for only.
    if (shown?.method === "code" || trouble?.method === "code") drop();
  }, [drop, shown?.method, trouble?.method]);

  const getCode = useCallback(() => {
    const number = normalizeLinkPhone(phone);
    if (number === null) return setPhoneInvalid(true);
    begin({ method: "code", phone: number });
  }, [begin, phone]);

  const changeSetup = useCallback((patch: Partial<WhatsAppLinkSetup>) => {
    setSaveProblem(null);
    setSetup((current) => ({ ...current, ...patch }));
  }, []);

  const linked = view?.phase === "linked" ? view : null;
  const linkedPhone = linked ? linked.phone ?? (shown?.method === "code" ? normalizeLinkPhone(phone) ?? "" : "") : "";

  const finish = useCallback(async (withoutHolders = false) => {
    if (!linked) return null;
    const chosen = withoutHolders ? { ...setup, choice: "several" as const } : setup;
    const save = () => api(`/api/whatsapp/numbers/${linked.number}/setup`, { method: "PUT", body: JSON.stringify(numberSetupOf(chosen)), timeoutMs: TIMEOUT_MS });
    if (withoutHolders) {
      if (numberSetupOf(chosen).name !== undefined) void save().catch(() => {});
    } else {
      setSaving(true);
      setSaveProblem(null);
      try {
        await save();
      } catch (error) {
        setSaveProblem(codeOf(error) === "no_holder" ? "gone" : "failed");
        return null;
      } finally {
        setSaving(false);
      }
    }
    return numberFromSetup(chosen, linkedPhone || "WhatsApp", linked.number, bots, departments);
  }, [linked, linkedPhone, setup, bots, departments]);

  const current = shown?.method === method ? shown : null;
  const live = current?.view.phase === "code" && now < current.expiresAt ? current.view : null;
  return useMemo(() => ({
    method,
    setMethod,
    qr: live?.method === "qr" ? { value: live.code, secondsLeft: linkSecondsLeft(current!.expiresAt, now) } : null,
    phone,
    setPhone,
    phoneInvalid,
    code: live?.method === "code" ? formatLinkCode(live.code) ?? live.code : null,
    getCode,
    waiting: current !== null && live === null,
    problem: trouble?.method === method ? trouble.problem : null,
    problemName: trouble?.method === method ? trouble.name : undefined,
    linkedAgain: linked !== null && again !== undefined,
    newQr,
    stage: linked && again === undefined ? "who" : "link",
    linkedPhone,
    setup,
    bots,
    departments,
    changeSetup,
    setupReady: linkSetupReady(setup, bots, departments),
    saving,
    saveProblem,
    finish,
  }), [method, setMethod, live, current, now, phone, setPhone, phoneInvalid, getCode, trouble, newQr, linked, again, linkedPhone, setup, bots, departments, changeSetup, saving, saveProblem, finish]);
}
