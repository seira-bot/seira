// The owner's own computer: reads the sign-ins of the sites the person chose and seals them for one ticket of their server.
// Security: cookies leave this module only sealed, and no result or error of it holds a cookie or a site nobody chose.
import { SITE_COPY_INFO, SITE_COPY_MAX_BYTES, siteCopyAAD, type SiteCopyBinding } from "../../shared/site-copy-envelope.ts";
import type { ImportCookie } from "../browser-sites.ts";
import { decodeBase64URL, hpkeSuite } from "../hpke.ts";
import { ChromeImportError } from "./chrome-import/errors.ts";
import { createChromeImportService, type ChromeImportDeps, type ChromeProfileSummary, type SensitiveLabel } from "./chrome-import/service.ts";
import { checkSiteCopy, neverCopied, type SiteCopyRefusal } from "./site-copy-rules.ts";

/** One site of a profile. A site with `refused` is never copied, and the person learns why. */
export interface SiteCopyChoice {
  site: string;
  cookies: number;
  refused: SensitiveLabel | null;
  suggested: boolean;
}

export interface SiteCopyListing {
  /** Good for one copy, for five minutes. */
  listing: string;
  sites: SiteCopyChoice[];
}

export interface SiteCopySealInput {
  listing: string;
  binding: SiteCopyBinding;
  /** The server's key for this ticket, in base64url. */
  publicKey: string;
}

export interface SealedSiteCopy {
  encapsulatedKey: string;
  ciphertext: string;
  /** Cookies of the chosen sites that stay on this computer: expired, unreadable, or against a rule. */
  skipped: number;
}

export type SiteCopySendProblem = SiteCopyRefusal | "badKey" | "nothing" | "browser" | "failed";

/** `message` has words for the person only when the problem is `browser`. */
export class SiteCopySendError extends Error {
  readonly problem: SiteCopySendProblem;
  constructor(problem: SiteCopySendProblem, message = "Seira could not copy these sign-ins.") {
    super(message);
    this.name = "SiteCopySendError";
    this.problem = problem;
  }
}

export interface SiteCopySender {
  profiles(): Promise<ChromeProfileSummary[]>;
  sites(profileId: string): Promise<SiteCopyListing>;
  /** Throws unless every site is on this listing and may be copied. It reads no cookie and does not use up the listing. */
  check(listing: string, sites: readonly string[]): Promise<void>;
  seal(input: SiteCopySealInput): Promise<SealedSiteCopy>;
}

/** One process serves one person, so every listing has the same caller. */
const CALLER = "sender";

/** The error as it may leave this module. Any other than our own may carry a path or a value. */
export function siteCopySendError(error: unknown): SiteCopySendError {
  if (error instanceof SiteCopySendError) return error;
  if (error instanceof ChromeImportError) return new SiteCopySendError("browser", error.message);
  return new SiteCopySendError("failed");
}

const sitesRefusal = (sites: readonly string[]): SiteCopyRefusal | null => {
  const named = checkSiteCopy({ sites, cookies: [] }, 0);
  return named.ok ? null : named.reason;
};

/** The cookies the receiving server will take. It refuses a whole set for one bad cookie, so each is checked alone first. */
function acceptable(cookies: readonly ImportCookie[], sites: readonly string[], nowUnix: number): ImportCookie[] {
  const fine = cookies.filter((cookie) => {
    const host = cookie.domain.replace(/^\./u, "");
    const own = sites.filter((site) => host === site || host.endsWith(`.${site}`));
    if (own.length === 0) return false;
    const alone = checkSiteCopy({ sites: own, cookies: [cookie] }, nowUnix);
    return alone.ok && alone.cookies.length === 1;
  });
  if (fine.length === 0) throw new SiteCopySendError("nothing");
  const all = checkSiteCopy({ sites, cookies: fine }, nowUnix);
  if (!all.ok) throw new SiteCopySendError(all.reason);
  return all.cookies;
}

async function sealCookies(cookies: readonly ImportCookie[], { binding, publicKey }: SiteCopySealInput): Promise<{ encapsulatedKey: string; ciphertext: string }> {
  const suite = await hpkeSuite();
  const raw = decodeBase64URL(publicKey, 65);
  const recipientPublicKey = raw && await suite.kem.deserializePublicKey(raw).catch(() => null);
  if (!recipientPublicKey) throw new SiteCopySendError("badKey");
  const plain = new TextEncoder().encode(JSON.stringify({ cookies }));
  try {
    if (plain.length > SITE_COPY_MAX_BYTES) throw new SiteCopySendError("tooLarge");
    const { enc, ct } = await suite.seal({ recipientPublicKey, info: new TextEncoder().encode(SITE_COPY_INFO) }, plain, siteCopyAAD(binding));
    return { encapsulatedKey: Buffer.from(enc).toString("base64url"), ciphertext: Buffer.from(ct).toString("base64url") };
  } finally {
    plain.fill(0);
  }
}

export function createSiteCopySender(deps: ChromeImportDeps = {}): SiteCopySender {
  const now = deps.now ?? Date.now;
  const service = createChromeImportService(deps);
  const listed = new Map<string, ReadonlySet<string>>();
  return {
    profiles: () => service.profiles(),

    async sites(profileId) {
      const { ticket, sites } = await service.sites(profileId, CALLER);
      const choices = sites.flatMap(({ site, cookies, suggested }) => {
        const refused = neverCopied(site);
        if (!refused && sitesRefusal([site])) return [];
        return [{ site, cookies, refused, suggested: suggested && !refused }];
      });
      listed.set(ticket, new Set(choices.map(({ site }) => site)));
      return { listing: ticket, sites: choices };
    },

    async check(listing, sites) {
      const refusal = sitesRefusal(sites);
      if (refusal) throw new SiteCopySendError(refusal);
      if (!sites.every((site) => listed.get(listing)?.has(site))) throw new SiteCopySendError("badSite");
    },

    async seal(input) {
      const { sites } = input.binding;
      const refusal = sitesRefusal(sites);
      if (refusal) throw new SiteCopySendError(refusal);
      let sealed: { encapsulatedKey: string; ciphertext: string } | undefined;
      let left = 0;
      const read = await service.run({
        ticket: input.listing,
        caller: CALLER,
        sites: [...sites],
        async write(cookies) {
          const sent = acceptable(cookies, sites, now() / 1000);
          left = cookies.length - sent.length;
          sealed = await sealCookies(sent, input);
          return { running: false, sites: [] };
        },
      });
      if (!sealed) throw new SiteCopySendError("failed");
      return { ...sealed, skipped: read.skipped + left };
    },
  };
}
