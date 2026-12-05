import { api } from "@/state/store";
import type { BriefingAction, BriefingActionAnswer, BriefingView } from "../../../shared/briefing";

export const loadBriefing = (): Promise<BriefingView> => api<BriefingView>("/api/briefing");

export const sendCardAction = (id: string, action: BriefingAction): Promise<BriefingActionAnswer> =>
  api<BriefingActionAnswer>(`/api/briefing/cards/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ action }) });
