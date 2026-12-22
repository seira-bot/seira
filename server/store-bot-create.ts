import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { BotRecord } from "./store.ts";

export type BotCreateProfile = Partial<Pick<BotRecord,
  "name" | "title" | "description" | "soul" | "color" | "mascotExpression" | "mascotPersonality" | "mascotBody" |
  "mascotFaceColor" | "mascotAccessories" | "modelSelection" | "section" | "cwd" | "visibility" |
  "toolScope" | "createdBy" | "reportsTo"
>> & { approvalMode?: Exclude<ApprovalMode, "custom"> };

export type BotCopiedFields = Partial<Omit<BotRecord,
  "id" | "threadId" | "tasks" | "name" | "visibility" | "access" | "createdBy" | "reportsTo" | "createRetry" | "resumeCursors" | "createdAt"
>>;

export interface BotCreateOptions {
  /** The rest of a copied bot, saved in the same write that first records it. */
  copied?: BotCopiedFields;
  seedMessages?: boolean;
  id?: string;
  threadId?: string;
  beforeShown?: (bot: BotRecord) => void;
  createRetry?: BotRecord["createRetry"];
}
