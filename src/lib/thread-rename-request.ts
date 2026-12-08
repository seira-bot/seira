import { useState } from "react";
import { usePageRequest } from "@/lib/page-requests";

/** The header's rename state. While `enabled`, a page request to rename the thread starts it. */
export function useThreadRename(enabled: boolean): [boolean, (renaming: boolean) => void] {
  const [renaming, setRenaming] = useState(false);
  usePageRequest("rename-thread", () => setRenaming(true), enabled);
  return [renaming, setRenaming];
}
