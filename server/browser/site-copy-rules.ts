import { parse } from "tldts";

import type { ImportCookie } from "../browser-sites.ts";
import { sensitivityOf, validHost, type SensitiveLabel } from "./chrome-import/sites.ts";

/** Limits of one set of cookies that a person sends from their own computer. */
export const SITE_COPY_LIMITS = {
  sites: 50,
  cookies: 1_500,
  /** One cookie's name and value, in bytes: the most a browser keeps. */
  cookieBytes: 4_096,
  /** The most a browser takes, counted after it percent-encodes the path. */
  pathBytes: 1_024,
  /** Every name, value, host and path together, in bytes. */
  totalBytes: 1024 * 1024,
  lifetimeSeconds: 30 * 24 * 60 * 60,
} as const;

/** Says which rule refused the set. It never repeats a site, a host, a name or a value. */
export type SiteCopyRefusal = "shape" | "tooMany" | "tooLarge" | "badSite" | "sensitive" | "otherSite";

export type SiteCopyResult =
  | { ok: true; sites: string[]; cookies: ImportCookie[]; expired: number }
  | { ok: false; reason: SiteCopyRefusal };

// Best effort: names of the big providers, their sister sites and well-known banks and wallets. A name counts under every
// ending, so country domains (google.co.id, live.nl) are covered too.
const PROVIDERS: Record<SensitiveLabel, ReadonlySet<string>> = {
  identity: new Set([
    "microsoft", "microsoftonline", "microsoftonline-p", "live", "office", "office365", "sharepoint", "onedrive", "azure", "windows",
    "windowsazure", "microsoft365", "onmicrosoft", "b2clogin", "ciamlogin", "msauth", "msftauth", "msn", "bing", "skype", "xbox", "apple", "icloud", "okta", "oktapreview", "okta-emea", "okta-gov",
    "onelogin", "auth0", "duo", "duosecurity", "pingidentity", "pingone", "jumpcloud", "1password", "lastpass", "bitwarden", "dashlane",
    "keepersecurity", "nordpass", "workos",
  ]),
  email: new Set([
    "google", "googlemail", "gmail", "youtube", "youtu", "blogger", "googleusercontent", "googleapis", "gstatic", "withgoogle", "android",
    "outlook", "hotmail", "yahoo", "yahoodns", "ymail", "rocketmail", "aol", "proton", "protonmail", "protonvpn", "pm", "fastmail",
    "hey", "zoho", "zohomail", "zohocloud", "yandex", "ya", "gmx", "tutanota", "tuta", "posteo", "mailfence", "hushmail", "runbox",
    "naver", "daum", "qq", "163", "126", "rediff", "laposte", "libero",
  ]),
  financial: new Set([
    "klikbca", "mybca", "jago", "linkaja", "shopeepay", "xendit", "midtrans", "doku", "santander", "bbva", "ing", "rbc", "natwest",
    "lloyds", "halifax", "starling", "n26", "bunq", "klarna", "afterpay", "affirm", "cash", "squareup", "adyen", "payoneer", "skrill",
    "plaid", "intuit", "alipay", "paytm", "phonepe", "interactivebrokers", "webull", "crypto", "blockchain", "gemini", "okx", "bybit",
    "kucoin", "bitfinex", "bitstamp", "metamask", "indodax", "cimbniaga", "danamon", "ocbc", "ocbcnisp", "cimbclicks", "btn", "permata", "pnc", "usaa", "itau",
  ]),
};
const IDENTITY_DOMAINS = new Set(["id.me", "login.gov"]);
const MAIL_DOMAINS = new Set(["mail.com", "mac.com", "mail.ru", "bk.ru", "inbox.ru", "list.ru", "web.de", "me.com", "mailbox.org", "t-online.de"]);
/** Endings that one of these companies owns, such as blog.google. Endings anyone can register under, such as .live, stay out. */
const OWN_ENDINGS: Record<string, SensitiveLabel> = {
  google: "email", youtube: "email", gmail: "email", android: "email", yahoo: "email", aol: "email",
  apple: "identity", microsoft: "identity", azure: "identity", office: "identity", hotmail: "identity", skype: "identity", bing: "identity", windows: "identity", xbox: "identity",
};
/** Endings of private networks. */
const LOCAL_ENDINGS = new Set(["lan", "corp", "home", "intranet", "private", "arpa", "localdomain", "onion"]);
/** Names a company gives its own mail and sign-in servers, anywhere below its domain. `login`, `auth` and `accounts` stay out: ordinary sites
 * keep their own sign-in there. */
const HOST_LABELS: Record<string, SensitiveLabel> = {
  mail: "email", webmail: "email", owa: "email", imap: "email", exchange: "email", sso: "identity", idp: "identity", adfs: "identity",
};

/** Why a host is never copied to another server, or null. The sending side leaves these hosts out before it sends. */
export function neverCopied(host: string): SensitiveLabel | null {
  const known = sensitivityOf(host);
  if (known) return known;
  const { domain, domainWithoutSuffix, publicSuffix, subdomain } = parse(host, { validateHostname: false });
  for (const label of ["identity", "email", "financial"] as const) {
    if (PROVIDERS[label].has(domainWithoutSuffix ?? "")) return label;
  }
  if (IDENTITY_DOMAINS.has(domain ?? "")) return "identity";
  if (MAIL_DOMAINS.has(domain ?? "")) return "email";
  if (Object.hasOwn(OWN_ENDINGS, publicSuffix ?? "")) return OWN_ENDINGS[publicSuffix!]!;
  const named = (subdomain ?? "").split(".").find((label) => Object.hasOwn(HOST_LABELS, label));
  return named ? HOST_LABELS[named]! : null;
}

/** The registrable domain of a lower-case DNS name. Null for an address, a private network's name and a bare public suffix
 * such as `co.uk`. Below the domain a label may have a `_` or start or end with a `-`, as browsers allow. A browser reads a name whose last label is a number (`127.1`, `0x7f.1`) as an address. */
function registrable(host: string): string | null {
  if (host.length > 253 || !validHost(host.replaceAll("_", "-"))) return null;
  const labels = host.split(".");
  if (!labels.every((label) => /^[a-z0-9_-]{1,63}$/u.test(label))) return null;
  const last = labels.at(-1)!;
  if (!/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/u.test(last) || LOCAL_ENDINGS.has(last)) return null;
  const { domain } = parse(host, { allowPrivateDomains: true, validateHostname: false });
  return domain?.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)) ? domain : null;
}

const isSite = (value: unknown): value is string => typeof value === "string" && registrable(value) !== null;

/** The host is the site or below it, and both have one registrable domain: under a suffix the public list has only below
 * the site, two hosts belong to two owners. */
const belongsTo = (host: string, site: string) => (host === site || host.endsWith(`.${site}`)) && registrable(host) === registrable(site);

const hostOf = (domain: string) => (domain.startsWith(".") ? domain.slice(1) : domain);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** No control character and no `;`, which would end the value in a cookie header. */
const plain = (value: unknown): value is string => typeof value === "string" && !/[\p{Cc};]/u.test(value);

/** A browser refuses a cookie that breaks its name's promise, and every other cookie sent with it. */
function keepsPrefix({ name, value, domain, path, secure, httpOnly }: Omit<ImportCookie, "expires">): boolean {
  const prefix = /^__(secure|host-http|host|http)-/iu.exec(name || value)?.[1]?.toLowerCase();
  if (!prefix) return true;
  if (name === "" || !secure || (prefix.includes("http") && !httpOnly)) return false;
  return !prefix.startsWith("host") || (path === "/" && !domain.startsWith("."));
}

const encodedBytes = (path: string) => Buffer.byteLength(path) + 2 * Buffer.byteLength(path.replace(/[\w/.~%!$&'()*+,=:@-]/gu, ""));

function readCookie(raw: unknown): ImportCookie | null {
  if (!isRecord(raw)) return null;
  const { name, value, domain, path, expires, httpOnly, secure, sameSite, partitionKey, partitionKeyOpaque } = raw;
  // A cookie another site's page keeps for this one must not become this site's own cookie.
  if ((partitionKey !== undefined && partitionKey !== null && partitionKey !== "") || partitionKeyOpaque === true) return null;
  if (!plain(name) || name.includes("=") || !plain(value) || (name === "" && (value === "" || value.includes("=")))) return null;
  if (name !== name.trim() || value !== value.trim()) return null;
  if (!plain(path) || !path.startsWith("/") || path !== path.trimEnd() || encodedBytes(path) > SITE_COPY_LIMITS.pathBytes || typeof domain !== "string") return null;
  if (typeof expires !== "number" || !Number.isFinite(expires) || typeof httpOnly !== "boolean" || typeof secure !== "boolean") return null;
  if (!keepsPrefix({ name, value, domain, path, secure, httpOnly })) return null;
  if (sameSite !== undefined && sameSite !== "Strict" && sameSite !== "Lax" && sameSite !== "None") return null;
  return { name, value, domain, path, expires, httpOnly, secure, ...(sameSite && (sameSite !== "None" || secure) ? { sameSite } : {}) };
}

/**
 * The receiving server's own check of a set of cookies, whatever the sender says it checked. One cookie that breaks a rule
 * refuses the whole set. Every cookie that passes ends within 30 days, also one that had no end (`expires` of -1).
 */
export function checkSiteCopy(input: unknown, nowUnix: number): SiteCopyResult {
  const refuse = (reason: SiteCopyRefusal): SiteCopyResult => ({ ok: false, reason });
  if (!isRecord(input) || !Array.isArray(input.sites) || !Array.isArray(input.cookies) || input.sites.length === 0) return refuse("shape");
  if (input.sites.length > SITE_COPY_LIMITS.sites || input.cookies.length > SITE_COPY_LIMITS.cookies) return refuse("tooMany");
  if (!input.sites.every(isSite)) return refuse("badSite");
  const sites = [...new Set(input.sites)];
  if (sites.some((site) => neverCopied(site))) return refuse("sensitive");

  const latest = Math.floor(nowUnix) + SITE_COPY_LIMITS.lifetimeSeconds;
  const kept = new Map<string, ImportCookie>();
  let total = 0;
  let expired = 0;
  for (const raw of input.cookies) {
    const cookie = readCookie(raw);
    if (!cookie) return refuse("shape");
    const own = Buffer.byteLength(cookie.name) + Buffer.byteLength(cookie.value);
    total += own + Buffer.byteLength(cookie.domain) + Buffer.byteLength(cookie.path);
    if (own > SITE_COPY_LIMITS.cookieBytes || total > SITE_COPY_LIMITS.totalBytes) return refuse("tooLarge");
    const host = hostOf(cookie.domain);
    if (!sites.some((site) => belongsTo(host, site))) return refuse("otherSite");
    if (neverCopied(host)) return refuse("sensitive");
    if (cookie.expires !== -1 && cookie.expires <= nowUnix) { expired += 1; continue; }
    const expires = cookie.expires === -1 ? latest : Math.min(cookie.expires, latest);
    kept.set(JSON.stringify([cookie.name, cookie.domain, cookie.path]), { ...cookie, expires });
  }
  return { ok: true, sites, cookies: [...kept.values()], expired };
}
