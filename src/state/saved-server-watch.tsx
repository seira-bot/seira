import { useEffect } from "react";
import { useSavedCopy } from "@/lib/saved-copy-page";
import { noteLiveData, watchServer } from "@/lib/server-answer";
import { useStoreSelector } from "./store-select";

export function SavedServerWatch() {
  const live = useStoreSelector((state) => state.hydrated === true);
  const waits = useSavedCopy() !== null && !live;
  useEffect(() => (waits ? watchServer() : undefined), [waits]);
  useEffect(() => { if (live) noteLiveData(); }, [live]);
  return null;
}
