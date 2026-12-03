import { useCallback, useEffect, useRef, useState } from "react";

import {
  advanceWhatsAppInstall, startWhatsAppInstall, whatsappNotInstalled, WHATSAPP_PLACEHOLDER_SIZE_MB,
  type WhatsAppInstall, type WhatsAppInstallFailure,
} from "../../shared/whatsapp-app";

const TICK_MS = 450;
const STEP_MB = 1.4;
const FAIL_AT_MB = 8.4;

export interface WhatsAppInstallControls {
  state: WhatsAppInstall;
  install: () => void;
  installFromFile: () => void;
}

/** A fake install for the preview: the first try stops in the download, every later try finishes. It makes no request. */
export function useWhatsAppInstallFixture(totalMb: number = WHATSAPP_PLACEHOLDER_SIZE_MB): WhatsAppInstallControls {
  const [state, setState] = useState<WhatsAppInstall>(() => whatsappNotInstalled(totalMb));
  const attempts = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const running = state.phase === "installing";
  useEffect(() => {
    if (!running) return undefined;
    timer.current = setTimeout(() => {
      setState((current) => {
        if (current.phase !== "installing") return current;
        if (attempts.current === 1 && current.step === "download" && current.doneMb >= FAIL_AT_MB) {
          const reason: WhatsAppInstallFailure = "download";
          return { phase: "failed", reason, totalMb: current.totalMb };
        }
        return advanceWhatsAppInstall(current, STEP_MB);
      });
    }, TICK_MS);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [running, state]);

  const install = useCallback(() => {
    attempts.current += 1;
    setState(startWhatsAppInstall(totalMb));
  }, [totalMb]);

  const installFromFile = useCallback(() => {
    attempts.current += 1;
    setState({ phase: "installing", step: "check", doneMb: totalMb, totalMb });
  }, [totalMb]);

  return { state, install, installFromFile };
}
