import type { WhatsAppDriver } from "./driver.ts";
import type { WhatsAppInstaller } from "./install.ts";

/** Wait before the next try after an update failed. */
export const WHATSAPP_UPDATE_RETRY_MS = 15 * 60_000;

/** How long the numbers may show `updating` after the new build started. After that they show their real status. */
export const WHATSAPP_UPDATE_SHOWN_MS = 2 * 60_000;

export interface WhatsAppUpdateOptions {
  /** Its `executable` option must be `installer.verifiedExecutable`, so the restart runs the new build. */
  driver: WhatsAppDriver;
  installer: Pick<WhatsAppInstaller, "install" | "newerThanStarted" | "removeOldBuilds">;
  retryMs?: number;
  shownMs?: number;
  /** Receives a short reason code. */
  onProblem?: (code: string) => void;
}

/**
 * When WhatsApp refuses the running version, installs the build that this version of Seira pins and restarts with it.
 * The numbers show `updating` until they are connected again, or for `shownMs` after the restart. Call the returned
 * function before the driver is stopped for good: an update that runs then does not start it again.
 */
export function keepWhatsAppUpdated({ driver, installer, retryMs = WHATSAPP_UPDATE_RETRY_MS, shownMs = WHATSAPP_UPDATE_SHOWN_MS, onProblem }: WhatsAppUpdateOptions): () => void {
  let stopped = false;
  let running = false;
  let retry: NodeJS.Timeout | undefined;
  let shown: NodeJS.Timeout | undefined;

  async function update(): Promise<void> {
    // Each linked number reports the same refusal, so one update answers all of them.
    if (stopped || running || retry) return;
    if (!installer.newerThanStarted()) {
      // WhatsApp may have refused the new build too, and then the numbers still show the update.
      driver.setUpdating(false);
      return onProblem?.("no_newer_build");
    }
    running = true;
    clearTimeout(shown);
    driver.setUpdating(true);
    try {
      await installer.install();
      if (stopped) return;
      // The program may have ended and started again with the new build while the install ran.
      if (installer.newerThanStarted()) {
        driver.setUpdating(true);
        await driver.stop();
        if (stopped) return;
        // The person may have uninstalled WhatsApp while the old program ended.
        if (!installer.newerThanStarted()) return driver.setUpdating(false);
        driver.start();
      }
      shown = setTimeout(() => driver.setUpdating(false), shownMs);
      shown.unref?.();
      // From here the new build may be refused too, and that must get an answer.
      running = false;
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
    clearTimeout(shown);
    unsubscribe();
  };
}
