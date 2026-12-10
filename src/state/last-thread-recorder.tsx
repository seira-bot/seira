import { useContext, useEffect, useSyncExternalStore } from "react";

import { rememberLastThread } from "@/lib/last-thread";

import { StoreSourceContext } from "./store-context";
import { chatOnScreen } from "./thread-navigation";

const never = () => () => {};

/** Writes the thread on screen to the device's memory, for each bot and room. Mount once under the store. */
export function LastThreadRecorder() {
  const source = useContext(StoreSourceContext);
  const key = useSyncExternalStore(
    source?.subscribe ?? never,
    () => {
      const shown = source ? chatOnScreen(source.getState()) : undefined;
      return shown ? `${shown.ownerId}\n${shown.threadId}` : "";
    },
    () => "",
  );
  useEffect(() => {
    const [owner, thread] = key.split("\n");
    if (owner && thread) rememberLastThread(owner, thread);
  }, [key]);
  return null;
}
