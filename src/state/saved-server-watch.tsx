import { useEffect } from "react";
import { useSavedCopy } from "@/lib/saved-copy-page";
import { watchServer } from "@/lib/server-answer";
import { useStoreSelector } from "./store-select";

export function SavedServerWatch() {
  const live = useStoreSelector((state) => state.hydrated === true);
  const waits = useSavedCopy() !== null && !live;
  useEffect(() => (waits ? watchServer() : undefined), [waits]);
  return null;
}
