import { useEffect } from "react";

import { rememberLastThread } from "@/lib/last-thread";

import { useStoreSelector } from "./store-select";
import { chatOnScreen } from "./thread-navigation";

/** Writes the thread on screen to the device's memory, for each bot and room. Mount once under the store. */
export function LastThreadRecorder() {
  const owner = useStoreSelector((state) => chatOnScreen(state)?.ownerId);
  const thread = useStoreSelector((state) => chatOnScreen(state)?.threadId);
  useEffect(() => {
    if (owner && thread) rememberLastThread(owner, thread);
  }, [owner, thread]);
  return null;
}
