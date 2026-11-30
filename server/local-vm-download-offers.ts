import type { ContainerComputerStatus } from "./container-computer.ts";

/** The runtime runs and only the desktop image is missing: Seira can build it, once the person agrees to the download. */
export function localVmNeedsImage(status: ContainerComputerStatus): boolean {
  return Boolean(status.runtime) && status.daemonUp && !status.image && status.container === "missing" && status.create_supported;
}

/** A Private desktop that first needs its image download starts only on the person's word: the bot's first pick in a
 * thread only offers it, and a pick after the person's next message lets that thread's turn download it. */
export function createLocalVmDownloadOffers() {
  const offered = new Map<string, string | null>();
  const agreed = new Set<string>();
  return {
    /** True when the person wrote after this thread's offer; otherwise records the offer and returns false. */
    pick(threadId: string, latestPersonMessage: string | null): boolean {
      if (offered.has(threadId) && offered.get(threadId) !== latestPersonMessage) {
        offered.delete(threadId);
        agreed.add(threadId);
        return true;
      }
      offered.set(threadId, latestPersonMessage);
      return false;
    },
    agreed: (threadId: string): boolean => agreed.has(threadId),
    done(threadId: string): void {
      agreed.delete(threadId);
      offered.delete(threadId);
    },
  };
}
