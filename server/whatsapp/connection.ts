import { statSync } from "node:fs";

import type { WhatsAppConnectionDetails } from "../../shared/whatsapp-number-settings.ts";
import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver } from "./driver.ts";
import { listMediaFiles } from "./media-files.ts";

/** How often the time of a number that stays connected is written down. */
export const WA_LAST_SEEN_MS = 5 * 60_000;

export interface WhatsAppConnections {
  details(numberId: string): WhatsAppConnectionDetails;
  /** Writes the time down for the numbers that are connected now. */
  stop(): void;
}

export interface WhatsAppConnectionsDeps {
  chats: Pick<ChatStore, "file" | "mediaDir" | "delivery">;
  driver: Pick<WhatsAppDriver, "onStatus">;
  log: (line: string) => void;
}

/** Remembers when each number was last connected, also over a restart, and measures the storage. Open it before a number is registered. */
export function openWhatsAppConnections({ chats, driver, log }: WhatsAppConnectionsDeps): WhatsAppConnections {
  const connected = new Set<string>();

  function seen(numberId: string): void {
    try {
      chats.delivery.setLastSeen(numberId);
    } catch {
      log("the time of a connection could not be written down");
    }
  }

  function sizes(): { storageBytes: number; downloadedBytes: number } | undefined {
    try {
      const files = [chats.file, `${chats.file}-wal`, `${chats.file}-shm`].map((file) => statSync(file, { throwIfNoEntry: false })?.size ?? 0);
      const downloadedBytes = listMediaFiles(chats.mediaDir).reduce((sum, { size }) => sum + size, 0);
      return { storageBytes: [...files, downloadedBytes].reduce((sum, size) => sum + size, 0), downloadedBytes };
    } catch {
      return undefined;
    }
  }

  const detach = driver.onStatus((numberId, status) => {
    if (status?.state === "connected") connected.add(numberId);
    else if (!connected.delete(numberId)) return;
    seen(numberId);
  });
  const timer = setInterval(() => connected.forEach(seen), WA_LAST_SEEN_MS);
  timer.unref?.();

  return {
    details(numberId) {
      const lastSeenAt = chats.delivery.lastSeen(numberId), bytes = sizes();
      return { ...(lastSeenAt === undefined ? {} : { lastSeenAt }), ...(bytes === undefined ? {} : bytes) };
    },
    stop() {
      detach();
      clearInterval(timer);
      connected.forEach(seen);
    },
  };
}
