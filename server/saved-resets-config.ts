import { z } from "zod";

export const savedCodexResetsSchema = z.object({ enabled: z.boolean(), keep: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional() }).strict();
export type SavedCodexResetsConfig = z.output<typeof savedCodexResetsSchema>;
