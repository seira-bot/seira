import { useCallback, useEffect, useRef, useState } from "react";

import { formatLinkCode, normalizeLinkPhone, qrSecondsLeft, WHATSAPP_QR_LIFETIME_S, type WhatsAppLinkMethod } from "../../shared/whatsapp-link";

const TICK_MS = 1000;
const FIXTURE_CODES = ["K7QD2PXM", "R4TN8WJC", "M9HB3VFZ"];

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
}

/** A fake link flow for the preview: the code and the QR are made up, and nothing is sent anywhere. */
export function useWhatsAppLinkFixture(open: boolean): WhatsAppLinkControls {
  const [method, setMethodState] = useState<WhatsAppLinkMethod>("qr");
  const [qrRound, setQrRound] = useState(0);
  const [shownAt, setShownAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [phone, setPhoneState] = useState("");
  const [phoneInvalid, setPhoneInvalid] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const codeRound = useRef(0);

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

  useEffect(() => {
    if (open) return;
    setMethodState("qr");
    setPhoneState("");
    setPhoneInvalid(false);
    setCode(null);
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
  };
}
