import type { CopyOrigin } from "./shared-copy.ts";

/** One thing a bot put online, as the Published apps page shows it (GET /api/published-apps). */
export interface PublishedApp {
  id: string;
  /** `page`: a page published from this server to a Seira link. `netlify`: a site on the person's own Netlify account.
   * `included`: an app on the hosting the Cloud plan includes. */
  source: "page" | "netlify" | "included";
  title: string;
  /** Empty for an included app that has no address yet. */
  url: string;
  /** The bot whose folder or conversation it came from; `name` is empty once that bot is gone, and both are empty
   * for an included app whose project folder is gone. */
  bot: { id: string; name: string };
  /** A conversation the viewer can read where the bot published it, when one is known. */
  threadId?: string;
  publishedAt: number;
  /** The document or sheet the page is a read-only copy of, while that is still in its conversation. */
  copyOf?: CopyOrigin;
  /** `link`: anyone who has the link. `public`: the site answered without a login. `netlify-team`: it asked for a
   * Netlify login when last checked. `tailnet`: a page this server serves itself, to devices on its tailnet.
   * `invited`, `team`: a Seira link only the people invited to it, or the owner's team, can open, as it was when last
   * published. */
  access: "link" | "public" | "netlify-team" | "tailnet" | "invited" | "team" | "unknown";
  /** A Seira link's page in the person's Seira account, where they choose who can open it. */
  shareUrl?: string;
  /** The site's page in the person's Netlify account. */
  manageUrl?: string;
  /** An included app that can't be opened: `taken_down` by Seira, or `not_live` because no publish of it has
   * finished yet. A page this server serves itself is `not_live` while the server doesn't serve that address. Absent for
   * an app that is online. */
  status?: "taken_down" | "not_live";
  canDelete: boolean;
}

/** Opening it takes a sign-in, so it can't be shown in a frame here. */
export function opensWithLogin(app: Pick<PublishedApp, "access">): boolean {
  return app.access === "netlify-team" || app.access === "invited" || app.access === "team";
}

export interface PublishedAppsList {
  apps: PublishedApp[];
  /** How many of the apps the Cloud plan includes are in use (a team's, for the whole team). Absent where the plan's
   * included hosting doesn't reach this server. */
  included?: { used: number; max: number };
}

/** A page a bot showed in a chat with show_html: a draft on the Estates page, never online by itself. Exactly one of
 * botId and groupId says whose conversation it is. */
export interface DraftPage {
  threadId: string;
  messageId: string;
  title: string;
  at: number;
  /** A whiteboard the bot made as a page, not on Seira's own canvas. */
  whiteboard?: true;
  /** The page's link while it is online: it is an Estate then, not a draft. */
  publishedUrl?: string;
  /** Older messages of the conversation that show this same whiteboard. */
  repeats?: string[];
  botId?: string;
  groupId?: string;
  /** The bot or room that conversation belongs to. */
  name: string;
}

/** Why POST /api/published-apps/delete did not delete. `no_token` and `token_refused` come with `manageUrl`. */
export type PublishedAppDeleteRefusal = "gone" | "forbidden" | "no_token" | "token_refused" | "elsewhere" | "failed";

export interface PublishedAppDeleteFailure {
  error: string;
  code: PublishedAppDeleteRefusal;
  manageUrl?: string;
}

/** A site's own address on Netlify: https://<name>.netlify.app, with nothing but a path after it. */
export function isNetlifySiteUrl(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === "https:" && !url.username && !url.password && !url.port && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.netlify\.app$/.test(url.hostname.toLowerCase());
}
