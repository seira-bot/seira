/** What the person who may send a bug report draft reads. The text is the issue as it will be published, and the same text that Send report sends. */
export interface BugDraftView {
  id: string;
  from: "error" | "devs";
  by?: string;
  state: "offer" | "saved" | "sent" | "joined" | "opened";
  issue?: number;
  title: string;
  /** "What happened", written by the bot. */
  description: string;
  /** The rest of the issue: versions, the AI, recent activity, all cleaned. */
  diagnostics: string;
  /** The "What's included" list. */
  included: { version: string; platform: string; model?: string; activity: number };
  /** The relay takes the report in one click. False: the person opens a prefilled issue form and submits it there. */
  direct: boolean;
  /** A prefilled issue form with the same text, made on this machine. */
  formUrl: string;
  /** The lowercase hex sha256 of the exact text this view shows (title, description, diagnostics, version, platform, kind). A confirmation returns it, and the server sends only a text with the same digest. */
  digest?: string;
  /** An open report this app sent about the same error: this one is added to it. A report of another person carries only its public issue number. */
  same?: { issue?: number; title?: string; at?: number };
  /** Set when the draft answers a question of the Seira team: `description` is the answer. */
  answer?: { question: string; retired?: boolean };
}
