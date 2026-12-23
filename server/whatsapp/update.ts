import type { WhatsAppDriver } from "./driver.ts";
import type { WhatsAppInstaller } from "./install.ts";

/** Wait before the next try after an update failed. */
export const WHATSAPP_UPDATE_RETRY_MS = 15 * 60_000;

export interface WhatsAppUpdateOptions {
  /** Its `executable` option must be `installer.verifiedExecutable`, so the restart runs the new build. */
  driver: WhatsAppDriver;
  installer: Pick<WhatsAppInstaller, "install" | "newerThanStarted" | "removeOldBuilds">;
  retryMs?: number;
  /** Receives a short reason code. */
  onProblem?: (code: string) => void;
}

/**
 * When WhatsApp refuses the running version, installs the build that this version of Seira pins and restarts with it.
 * The numbers show `updating` until they are connected again. Call the returned function before the driver is stopped
 * for good: an update that runs then does not start it again.
 */
export function keepWhatsAppUpdated({ driver, installer, retryMs = WHATSAPP_UPDATE_RETRY_MS, onProblem }: WhatsAppUpdateOptions): () => void {
  let stopped = false;
  let running = false;
  let retry: NodeJS.Timeout | undefined;

  async function update(): Promise<void> {
    // Each linked number reports the same refusal, so one update answers all of them.
    if (stopped || running || retry) return;
    if (!installer.newerThanStarted()) return onProblem?.("no_newer_build");
    running = true;
    driver.setUpdating(true);
    try {
      await installer.install();
      if (stopped) return;
      // The program may have ended and started again with the new build while the install ran.
      if (installer.newerThanStarted()) {
        driver.setUpdating(true);
        await driver.stop();
        if (stopped) return;
        driver.start();
      }
      await installer.removeOldBuilds();
    } catch {
      if (stopped) return;
      onProblem?.("update_failed");
      driver.setUpdating(false);
      retry = setTimeout(() => {
        retry = undefined;
        void update();
      }, retryMs);
      retry.unref?.();
    } finally {
      running = false;
    }
  }

  const unsubscribe = driver.onEvent((event) => {
    if (event.type === "outdated") void update();
  });
  return () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
  };
}
