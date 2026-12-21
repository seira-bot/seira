import type { Dispatch } from "react";

import { api, type Action } from "@/state/store";

/** Saves a bot's new name from a sidebar row. A remote window asks the host, which owns the profile. */
export function commitBotName(dispatch: Dispatch<Action>, botId: string, name: string): void {
  if (window.ogb?.remoteClient?.active !== true) return dispatch({ type: "updateBot", botId, patch: { name } });
  void api(`/api/bots/${botId}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
    .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
    .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
}
