// Where a new server may pull a moved-out backup from. Security invariant: only an https address on the public internet,
// with no user name or password; a name must resolve only to public addresses, and the connection dials only an answer
// that was checked at connect time, so a second DNS answer cannot move the pull to a private address. A redirect is
// followed only to the same origin, so the move-out sign-in sent with the request never reaches another host.
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";

import { isPublicDomainAddress } from "./custom-domain.ts";
import { dialable, loopbackAllowed } from "./host/linked-servers-egress.ts";

export type MoveInAddressRule = "unreadable" | "not-https" | "credentials" | "not-public" | "not-found" | "resolves-private" | "redirect";

/** One text per rule, safe to show to the person. */
export const MOVE_IN_ADDRESS_REFUSALS: Readonly<Record<MoveInAddressRule, string>> = {
  unreadable: "That is not a server address. Enter it like https://old-server.example.com.",
  "not-https": "That address does not use https, so the backup was not pulled from it.",
  credentials: "That address holds a user name or a password. Enter the address without them.",
  "not-public": "That address is not a public internet address, so the backup was not pulled from it.",
  "not-found": "The address of that server could not be found.",
  "resolves-private": "That server name points to a private or local address, so the backup was not pulled from it.",
  redirect: "That server sent the download to another address, so the backup was not pulled from it.",
};

export interface MoveInAddressRefusal {
  rule: MoveInAddressRule;
  text: string;
}

export class MoveInAddressError extends Error {
  readonly rule: MoveInAddressRule;
  constructor(rule: MoveInAddressRule) {
    super(MOVE_IN_ADDRESS_REFUSALS[rule]);
    this.name = "MoveInAddressError";
    this.rule = rule;
  }
}

export interface MoveInAddressDeps {
  /** Resolves a host name. Default: the system resolver, all answers. A test stands in for DNS with it. */
  lookup?(host: string): Promise<LookupAddress[]>;
  /** Allow loopback, and plain http to it. Default: the linked-server test switch, honoured only on a fixture start. */
  allowLoopback?: boolean;
}

const refusal = (rule: MoveInAddressRule): MoveInAddressRefusal => ({ rule, text: MOVE_IN_ADDRESS_REFUSALS[rule] });

const bare = (hostname: string): string => hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
const isLoopback = (address: string): boolean => isIP(address) !== 0 && dialable(address, true) && !isPublicDomainAddress(address);
const namesThisMachine = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");

function parse(value: string | URL): URL | null {
  if (value instanceof URL) return value;
  try { return new URL(value.trim()); } catch { return null; }
}

/** The checks that need no DNS: scheme, user name or password, and an address literal or a name for this machine. */
export function moveInUrlRefusal(value: string | URL, allowLoopback: boolean = loopbackAllowed()): MoveInAddressRefusal | null {
  const url = parse(value);
  if (!url || !url.hostname) return refusal("unreadable");
  const host = bare(url.hostname);
  const local = isIP(host) ? isLoopback(host) : namesThisMachine(host);
  if (url.protocol !== "https:" && !(allowLoopback && local && url.protocol === "http:")) return refusal("not-https");
  if (url.username || url.password) return refusal("credentials");
  if (isIP(host) ? !dialable(host, allowLoopback) : local && !allowLoopback) return refusal("not-public");
  return null;
}

/** The origin a move-in pulls from, or the refusal of the text checks. */
export function moveInSourceOrigin(value: string, allowLoopback: boolean = loopbackAllowed()): { origin: string } | MoveInAddressRefusal {
  return moveInUrlRefusal(value, allowLoopback) ?? { origin: new URL(value.trim()).origin };
}

/** Every answer for the host when each one may be dialed; throws MoveInAddressError otherwise. */
export async function resolveMoveInHost(hostname: string, deps: MoveInAddressDeps = {}): Promise<LookupAddress[]> {
  const allowLoopback = deps.allowLoopback ?? loopbackAllowed();
  const name = bare(hostname);
  const family = isIP(name);
  let addresses: LookupAddress[];
  if (family) addresses = [{ address: name, family }];
  else {
    try { addresses = await (deps.lookup ?? ((one: string) => dnsLookup(one, { all: true, verbatim: true })))(name); }
    catch { throw new MoveInAddressError("not-found"); }
  }
  if (addresses.length === 0) throw new MoveInAddressError("not-found");
  if (!addresses.every((entry) => isIP(entry.address) !== 0 && dialable(entry.address, allowLoopback))) {
    throw new MoveInAddressError(family ? "not-public" : "resolves-private");
  }
  return addresses;
}

/** Full check of one address before any request: the text checks, then every address the name resolves to. */
export async function checkMoveInUrl(value: string | URL, deps: MoveInAddressDeps = {}): Promise<URL> {
  const allowLoopback = deps.allowLoopback ?? loopbackAllowed();
  const found = moveInUrlRefusal(value, allowLoopback);
  if (found) throw new MoveInAddressError(found.rule);
  const url = parse(value)!;
  const addresses = await resolveMoveInHost(url.hostname, { ...deps, allowLoopback });
  if (url.protocol === "http:" && !addresses.every((entry) => isLoopback(entry.address))) throw new MoveInAddressError("not-https");
  return url;
}

/** Whether a redirect from `from` to `location` may be followed: same origin only, and never with a user name or password. */
export function moveInRedirectRefusal(from: string | URL, location: string): MoveInAddressRefusal | null {
  let target: URL;
  try { target = new URL(location, from); } catch { return refusal("redirect"); }
  if (target.username || target.password) return refusal("credentials");
  return target.origin === new URL(from).origin ? null : refusal("redirect");
}

/** The lookup a new connection uses. It checks the answers it is about to dial, so a name that changed since the check cannot reach a private address. */
export function moveInLookup(deps: MoveInAddressDeps = {}): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, callback: (error: Error | null, address: string | LookupAddress[], family?: number) => void) => {
    resolveMoveInHost(hostname, deps).then((addresses) => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    }, (error: unknown) => callback(error instanceof Error ? error : new Error("lookup failed"), ""));
  }) as unknown as LookupFunction;
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

const addressError = (error: unknown): MoveInAddressError | null => {
  for (let at: unknown = error, depth = 0; at && depth < 5; at = (at as { cause?: unknown }).cause, depth += 1) {
    if (at instanceof MoveInAddressError) return at;
  }
  return null;
};

/** A fetch for the move-in pull. It checks every address before a request, dials only checked answers, and follows a
 * redirect of a GET or HEAD only to the same origin. Any refusal rejects with MoveInAddressError. */
export function moveInFetch(deps: MoveInAddressDeps = {}): typeof fetch {
  let agent: import("undici").Agent | undefined;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { Agent, fetch: fetchVia } = await import("undici");
    agent ??= new Agent({ connect: { lookup: moveInLookup(deps) } });
    const method = (init?.method ?? "GET").toUpperCase();
    let url = await checkMoveInUrl(input instanceof Request ? input.url : String(input), deps);
    for (let hops = 0; ; hops += 1) {
      let response: Response;
      try {
        response = await fetchVia(url, { ...init, redirect: "manual", dispatcher: agent } as Parameters<typeof fetchVia>[1]) as unknown as Response;
      } catch (error) {
        throw addressError(error) ?? error;
      }
      if (!REDIRECT.has(response.status)) return response;
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || hops >= MAX_REDIRECTS || (method !== "GET" && method !== "HEAD")) throw new MoveInAddressError("redirect");
      const refused = moveInRedirectRefusal(url, location);
      if (refused) throw new MoveInAddressError(refused.rule);
      url = await checkMoveInUrl(new URL(location, url), deps);
    }
  }) as typeof fetch;
}
