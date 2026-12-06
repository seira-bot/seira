import { useCallback, useEffect, useRef, useState } from "react";

import { formatLinkCode, normalizeLinkPhone, qrSecondsLeft, WHATSAPP_QR_LIFETIME_S, type WhatsAppLinkMethod } from "../../shared/whatsapp-link";
import {
  initialLinkSetup,
  linkSetupReady,
  numberFromSetup,
  type WhatsAppLinkSetup,
  type WhatsAppSetupBot,
  type WhatsAppSetupDepartment,
} from "../../shared/whatsapp-link-setup";
import type { WhatsAppNumberView } from "../../shared/whatsapp-numbers";

const TICK_MS = 1000;
const FIXTURE_CODES = ["K7QD2PXM", "R4TN8WJC", "M9HB3VFZ"];
/** How long the preview waits before it acts as if the phone linked the number. */
export const WHATSAPP_FIXTURE_LINK_MS = 8000;
const FIXTURE_QR_PHONE = "+1 555 0100 505";
const FIXTURE_NUMBER_NAME = "Corner shop";

/** Made-up bots and departments for the step after linking. Nothing here is a real bot. */
export const WHATSAPP_SETUP_BOTS_FIXTURE: readonly WhatsAppSetupBot[] = [
  { id: "b1", name: "Kiri" },
  { id: "b2", name: "Rhea" },
  { id: "b3", name: "Milo" },
];
export const WHATSAPP_SETUP_DEPARTMENTS_FIXTURE: readonly WhatsAppSetupDepartment[] = [
  { id: "d1", name: "Customer service", members: ["Theo", "Kiri"] },
  { id: "d2", name: "Finance", members: ["Rhea", "Milo"] },
];

/** The dialog first asks the person to link the phone, then who handles the number. */
export type WhatsAppLinkStage = "link" | "who";

export interface WhatsAppLinkControls {
  method: WhatsAppLinkMethod;
  setMethod: (method: WhatsAppLinkMethod) => void;
  /** A made-up value to draw, never a real link. A new one comes every `WHATSAPP_QR_LIFETIME_S` seconds. */
  qrValue: string;
  qrSecondsLeft: number;
  phone: string;
  setPhone: (value: string) => void;
  phoneInvalid: boolean;
  code: string | null;
  getCode: () => void;
  stage: WhatsAppLinkStage;
  setup: WhatsAppLinkSetup;
  bots: readonly WhatsAppSetupBot[];
  departments: readonly WhatsAppSetupDepartment[];
  changeSetup: (patch: Partial<WhatsAppLinkSetup>) => void;
  setupReady: boolean;
  /** The linked number as the number page shows it. With `withoutHolders` the person left without choosing, so nobody handles it yet. */
  finish: (withoutHolders?: boolean) => WhatsAppNumberView | null;
}

/** A fake link flow for the preview: the code and the QR are made up, and nothing is sent anywhere. */
export function useWhatsAppLinkFixture(open: boolean, linkAfterMs: number = WHATSAPP_FIXTURE_LINK_MS): WhatsAppLinkControls {
  const [method, setMethodState] = useState<WhatsAppLinkMethod>("qr");
  const [qrRound, setQrRound] = useState(0);
  const [shownAt, setShownAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [phone, setPhoneState] = useState("");
  const [phoneInvalid, setPhoneInvalid] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const codeRound = useRef(0);
  const numberRound = useRef(0);
  const [stage, setStage] = useState<WhatsAppLinkStage>("link");
  const [linkedPhone, setLinkedPhone] = useState(FIXTURE_QR_PHONE);
  const [setup, setSetup] = useState<WhatsAppLinkSetup>(() => initialLinkSetup(FIXTURE_NUMBER_NAME, WHATSAPP_SETUP_BOTS_FIXTURE, WHATSAPP_SETUP_DEPARTMENTS_FIXTURE));

  const showing = open && method === "qr";
  useEffect(() => {
    if (!showing) return undefined;
    const start = Date.now();
    setShownAt(start);
    setNow(start);
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [showing, qrRound]);

  useEffect(() => {
    if (!showing || now - shownAt < WHATSAPP_QR_LIFETIME_S * 1000) return;
    setQrRound((round) => round + 1);
  }, [showing, now, shownAt]);

  // The preview has no phone: a short time after a QR code or a code is shown, it acts as if the phone linked the number.
  const waiting = open && stage === "link" && (method === "qr" || code !== null);
  useEffect(() => {
    if (!waiting || !Number.isFinite(linkAfterMs)) return undefined;
    const timer = setTimeout(() => {
      setLinkedPhone(method === "code" ? (phone.trim().replace(/\s+/g, " ")) : FIXTURE_QR_PHONE);
      setStage("who");
    }, linkAfterMs);
    return () => clearTimeout(timer);
  }, [waiting, method, phone, linkAfterMs]);

  useEffect(() => {
    if (open) return;
    setMethodState("qr");
    setPhoneState("");
    setPhoneInvalid(false);
    setCode(null);
    setStage("link");
    setSetup(initialLinkSetup(FIXTURE_NUMBER_NAME, WHATSAPP_SETUP_BOTS_FIXTURE, WHATSAPP_SETUP_DEPARTMENTS_FIXTURE));
  }, [open]);

  const setPhone = useCallback((value: string) => {
    setPhoneState(value);
    setPhoneInvalid(false);
    setCode(null);
  }, []);

  const getCode = useCallback(() => {
    if (normalizeLinkPhone(phone) === null) {
      setPhoneInvalid(true);
      return;
    }
    const next = formatLinkCode(FIXTURE_CODES[codeRound.current % FIXTURE_CODES.length] ?? "");
    codeRound.current += 1;
    setCode(next);
  }, [phone]);

  const changeSetup = useCallback((patch: Partial<WhatsAppLinkSetup>) => setSetup((current) => ({ ...current, ...patch })), []);

  const finish = useCallback((withoutHolders = false) => {
    if (stage !== "who") return null;
    numberRound.current += 1;
    const chosen = withoutHolders ? { ...setup, choice: "several" as const } : setup;
    return numberFromSetup(chosen, linkedPhone, `n-linked-${numberRound.current}`, WHATSAPP_SETUP_BOTS_FIXTURE, WHATSAPP_SETUP_DEPARTMENTS_FIXTURE);
  }, [stage, setup, linkedPhone]);

  return {
    method,
    setMethod: setMethodState,
    qrValue: `preview-link-${qrRound}`,
    qrSecondsLeft: qrSecondsLeft(shownAt, now),
    phone,
    setPhone,
    phoneInvalid,
    code,
    getCode,
    stage,
    setup,
    bots: WHATSAPP_SETUP_BOTS_FIXTURE,
    departments: WHATSAPP_SETUP_DEPARTMENTS_FIXTURE,
    changeSetup,
    setupReady: linkSetupReady(setup, WHATSAPP_SETUP_BOTS_FIXTURE, WHATSAPP_SETUP_DEPARTMENTS_FIXTURE),
    finish,
  };
}
