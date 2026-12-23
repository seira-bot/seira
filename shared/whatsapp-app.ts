/** Where the WhatsApp app is in its install, in the words the Apps card shows. */
export type WhatsAppInstallStep = "download" | "check" | "start";

export const WHATSAPP_INSTALL_STEPS: readonly WhatsAppInstallStep[] = ["download", "check", "start"];

export type WhatsAppInstallFailure = "download" | "check";

export type WhatsAppInstall =
  | { phase: "idle"; totalMb: number }
  | { phase: "installing"; step: WhatsAppInstallStep; doneMb: number; totalMb: number }
  | { phase: "failed"; reason: WhatsAppInstallFailure; totalMb: number }
  | { phase: "installed" };

/**
 * What the server says about the install. `unavailable`: this computer has no pinned build, or this edition of Seira
 * must not download programs, so there is nothing to offer.
 */
export type WhatsAppInstallView = WhatsAppInstall | { phase: "unavailable" };

/** Size of the download in MB, shown on the Install button until the server reports the real size. */
export const WHATSAPP_PLACEHOLDER_SIZE_MB = 14;

export const whatsappNotInstalled = (totalMb: number = WHATSAPP_PLACEHOLDER_SIZE_MB): WhatsAppInstall => ({ phase: "idle", totalMb });

export function startWhatsAppInstall(totalMb: number): WhatsAppInstall {
  return { phase: "installing", step: "download", doneMb: 0, totalMb };
}

export const roundMb = (value: number): number => Math.round(value * 10) / 10;

/** From 0 to 1; every step after the download counts as a full download. */
export function whatsappInstallShare(state: WhatsAppInstall): number {
  if (state.phase === "installed") return 1;
  if (state.phase !== "installing") return 0;
  if (state.step !== "download") return 1;
  return state.totalMb > 0 ? Math.min(1, Math.max(0, state.doneMb / state.totalMb)) : 0;
}

export function advanceWhatsAppInstall(state: WhatsAppInstall, stepMb: number): WhatsAppInstall {
  if (state.phase !== "installing") return state;
  if (state.step === "download") {
    const doneMb = roundMb(Math.min(state.totalMb, state.doneMb + stepMb));
    return doneMb >= state.totalMb ? { ...state, doneMb: state.totalMb, step: "check" } : { ...state, doneMb };
  }
  if (state.step === "check") return { ...state, step: "start" };
  return { phase: "installed" };
}

/** True when the environment of the server turns the WhatsApp preview on. */
export const whatsappPreviewFromEnv = (env: Readonly<Record<string, string | undefined>>): boolean => env.SEIRA_WHATSAPP_PREVIEW === "1";
