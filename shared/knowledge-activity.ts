export const KNOWLEDGE_SOURCES = ["bundled", "private", "library", "project", "native", "imported"] as const;
export const KNOWLEDGE_SELECTIONS = ["command", "automatic"] as const;
export const KNOWLEDGE_STATUSES = ["selected", "read", "delivered", "failed", "unknown"] as const;
export const KNOWLEDGE_REASONS = ["unavailable", "changed", "rejected", "interrupted"] as const;

/** Host observations only. Delivery confirms the AI received instructions, not that it followed them. */
export interface KnowledgeSkill {
  name: string;
  source: typeof KNOWLEDGE_SOURCES[number];
  selection: typeof KNOWLEDGE_SELECTIONS[number];
  status: typeof KNOWLEDGE_STATUSES[number];
  reason?: typeof KNOWLEDGE_REASONS[number];
}

/** One Activity disclosure. Its time and count come only from the skills this reader can inspect. */
export interface KnowledgeTurn {
  at: string;
  threadId: string;
  turnId: string;
  skills: KnowledgeSkill[];
}
