import { createHash } from "node:crypto";
import { z } from "zod";

import { publicDigest, type DevsReportPayload } from "../devs-report.ts";

export const MAX_WAITING = 50;
export const MAX_OUTBOX = 20;
export const MAX_TRACKED = 100;
export const MAX_DRAFTS = 100;
export const QUESTION_TEXT = 600;
export const ANSWER_TEXT = 4_000;
export const MAX_QUESTIONS = 5;
export const MAX_OFFERED = 200;

export const id = z.string().min(1).max(200);
/** What a waiting message keeps: the report cuts it to its own limit only after the public cleaning. */
export const WAITING_TEXT_MAX = 20_000;
export const waitingSchema = z.object({ messageId: id, threadId: id, at: z.number(), text: z.string().max(20_000), words: z.string().max(20_000),
  sender: z.object({ name: z.string().max(200), id: z.string().max(200).optional() }).optional() });
export const draftId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const fingerprintSchema = z.object({ kind: z.string().max(200), step: z.string().max(200).optional(), frame: z.string().max(200).optional() });
export const payloadSchema = z.object({ installId: z.string(), source: z.literal("bot"), description: z.string(), appVersion: z.string(), platform: z.string(),
  diagnostics: z.string(), contactEmail: z.string().optional(), contact: z.string().optional(), title: z.string().max(200).optional(), fingerprint: fingerprintSchema.optional(),
  kind: z.enum(["bug", "feature"]).optional() });
export const digest = z.string().max(64);
export const queuedSchema = z.object({ messageId: id, threadId: id, payload: payloadSchema, firstAt: z.number(), attempts: z.number().int().min(0), nextAt: z.number(),
  /** Who wrote @devs, so a later try's line reads in their language. */
  person: z.string().max(200).optional(),
  /** The draft the person sent: a later try updates its line and tells nothing more. */
  draftId: draftId.optional(),
  /** The digest of the public text the person approved: a try that cleans to another text goes back to the person. */
  approved: digest.optional() });
/** A report a bot wrote. `for`: the reaction key of the one person who may read and send it. `sender`: their person key, for
 * the fix line's language and notification. `payload`: the issue as it will be published, kept until the relay takes it. */
export const draftSchema = z.object({ id: draftId, threadId: id, anchorId: id.optional(), for: z.string().min(1).max(200), sender: z.string().max(200).optional(),
  from: z.enum(["error", "devs"]), by: z.string().max(200).optional(), at: z.number(), hash: z.string().max(64).optional(), title: z.string().max(200),
  state: z.enum(["offer", "saved", "sent", "joined", "opened"]), issue: z.number().int().positive().optional(), payload: payloadSchema.optional(),
  activity: z.number().int().min(0).optional(), model: z.string().max(200).optional(), words: z.string().max(400).optional(),
  /** An answer to a question of the Seira team, instead of a report: `reportId` and `question` (a comment id) say where it goes. */
  answer: z.object({ reportId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), installId: z.string().max(64), question: z.string().regex(/^\d{1,20}$/),
    asked: z.string().max(QUESTION_TEXT), text: z.string().max(ANSWER_TEXT),
    /** The digest of the question text the person read. Absent in a draft an older version kept: the digest of `asked`. */
    digest: z.string().max(64).optional(),
    /** The question is gone: the draft is never sent. */
    retired: z.boolean().optional() }).optional() });
/** The payload with the consent of the person, when the approved digest is the digest of exactly this text. */
export const withConsent = (payload: DevsReportPayload, approved: string | undefined): DevsReportPayload =>
  approved !== undefined && approved === publicDigest(payload) ? { ...payload, consent: approved } : payload;
/** The digest of the answer text a person sees: the same binding as a report. */
export const answerDigest = (text: string): string => createHash("sha256").update(text).digest("hex");
/** What a person confirms when they send an answer: the question as they read it, and the answer text. */
export const answerConfirmation = (answer: { asked: string; digest?: string | undefined; text: string }): string =>
  answerDigest(JSON.stringify([answer.digest ?? answerDigest(answer.asked), answer.text]));
export const offeredSchema = z.object({ hash: z.string().max(64), for: z.string().max(200), at: z.number() });
/** A question the Seira team asked about a sent report: `at` when it was asked, `seen` when the chat told the person, `answered` when their answer went. */
export const questionSchema = z.object({ id: z.string().regex(/^\d{1,20}$/), text: z.string().max(QUESTION_TEXT), at: z.number(), seen: z.number(), answered: z.number().optional(),
  /** When the team withdrew or edited out the question, or its issue closed: it is no longer offered, and it stays here so the person is not told twice. */
  retired: z.number().optional() });
/** A report sent, followed until its fix runs here: `person` the reporter's key, `words` theirs (redacted, short) for the bot's note. */
export const trackedSchema = z.object({ reportId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), threadId: id, messageId: id, installId: z.string().max(64), at: z.number(),
  person: z.string().max(200).optional(), words: z.string().max(400).optional(), status: z.enum(["received", "fixed"]),
  fixedIn: z.string().max(40).nullable().optional(), running: z.boolean().optional(), told: z.number().optional(), noted: z.boolean().optional(),
  questions: z.array(questionSchema).max(MAX_QUESTIONS).optional() });
export const fileSchema = z.object({ version: z.literal(1), waiting: z.array(waitingSchema).max(MAX_WAITING), outbox: z.array(queuedSchema).max(MAX_OUTBOX),
  tracked: z.array(trackedSchema).max(MAX_TRACKED).optional(), drafts: z.array(draftSchema).max(MAX_DRAFTS).optional(), offered: z.array(offeredSchema).max(MAX_OFFERED).optional() });
/** What `report_bug` sends: a new report, or an answer to a question of the team. */
export const bodySchema = z.object({
  went_wrong: z.string().trim().min(1).max(2_000).optional(), answer: z.string().trim().min(1).max(ANSWER_TEXT).optional(), you_saw: z.string().trim().max(3_000).optional(), steps: z.string().trim().max(2_000).optional(),
  kind: z.enum(["bug", "feature"]).optional(), about_bots: z.array(z.string().trim().max(100)).max(4).optional(),
}).strict().refine((body) => body.went_wrong !== undefined || body.answer !== undefined);
export type Waiting = z.infer<typeof waitingSchema> & { answered?: boolean; offered?: boolean; restored?: boolean };
export type Queued = z.infer<typeof queuedSchema>;
export type Tracked = z.infer<typeof trackedSchema>;
export type Draft = z.infer<typeof draftSchema>;
