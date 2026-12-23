// The inviter's side of a link through Seira Relay: which links and invites may open a session, and what a stream of such
// a session may ask.
//
// Security invariants:
// - A session belongs to the one link or invite whose key opened it. Its streams never reach the server's own router:
//   an invite's session reaches ACCEPT_PATH, a link's session reaches GUEST_PATHS, and anything else is 404.
// - A stream's credential must be the one the session was opened with. Any other is refused and counts as a failed try.
//   FAILED_TRIES in TRIES_MS lock that link or invite out of the relay for LOCK_MS.
// - The relay admits only the invites and links named here now, and those whose session is still open: a used, expired,
//   ended, removed or locked one is not, and no key here opens a new session for it.
// - While a link's credential is being replaced (linked-servers-renew.ts), both the old and the new one open its sessions.
// - A removed link hears so inside its session. Nothing outside a session ends a link.
// Open risk: a handshake that no key here opens is not counted, since nothing in it says which link it was for.
import type { IncomingMessage, ServerResponse } from "node:http";

import { admissionHash } from "../../companion/src/e2e/credentials.ts";
import type { E2EDescriptor } from "../../companion/src/e2e/descriptor.ts";
import type { E2EGuest, E2EGuests } from "../../companion/src/e2e/registry.ts";
import { LEVEL_HEADER } from "../bot-link/protocol.ts";
import { linkAdmission, linkPsk, type LinkSecret } from "../bot-link/relay-keys.ts";
import { json } from "../harness/http.ts";
import type { RouteContext } from "../routes/table.ts";
import { inviteLive, linkSecrets, type LinksFile } from "./linked-servers-store.ts";

export const ACCEPT_PATH = "/api/linked-servers/accept";
export const GUEST_PATHS = { sync: "/api/linked-servers/sync", file: "/api/linked-servers/file" } as const;

/** Links this server carries through the relay as their host: with 20 phones, 2 pairing windows and one invite they fit
 * the relay's admission set. */
export const RELAY_LINKS_MAX = 8;
const FAILED_TRIES = 5;
const TRIES_MS = 5 * 60_000;
const LOCK_MS = 5 * 60_000;

/** The link (by its id) or the invite (by its code's hash) a relay session was opened for. */
export interface RelayPeer { kind: LinkSecret; id: string }

/** The host of the relay sessions, once it runs. */
export interface LinkRelayHost {
  /** What an invite carries to reach this server, or null while the relay identity is not known. */
  descriptor(): E2EDescriptor | null;
  /** How many more links and invites the relay can admit beside the phones and the ones it has. */
  room(): number;
  /** A link or invite was added: the relay hears of it now. */
  added(): void;
  /** One may be named no more: its sessions end once the answers in them have gone out, and the relay forgets it. */
  dropped(): void;
  /** This guest's sessions that another secret than one of `keys` opened end now, and the relay forgets their values. */
  outdated(guest: string, keys: readonly string[]): void;
  /** An admin removed this link: as `dropped`, and its joiner is told inside its sessions that the link is over. */
  removed(guest: string): void;
}

/** Why an open session of a link or invite was ended to make room: it had more sessions than one may hold, all of them
 * together had more than they may hold, or phones took its place in the relay's admission set. */
export type EvictReason = "own" | "shared" | "room";

/** What the host of the relay sessions needs from the linked servers. */
export interface LinkGuests {
  named: E2EGuests;
  /** `key`: which of the guest's secrets opened the session, as `named` gave it. */
  serve(guest: string, req: IncomingMessage, res: ServerResponse, key?: string): Promise<void>;
  attach(host: LinkRelayHost): void;
  /** `descriptor()` answers something new: another relay host id or other nodes. */
  moved(): void;
  /** One of this guest's open sessions was ended to make room. */
  evicted(guest: string, reason: EvictReason): void;
}

type Request = Pick<RouteContext, "req" | "res" | "url" | "path" | "method">;

/** What a relayed session may ask, by `METHOD path`. */
const ROUTES: ReadonlyMap<string, { kind: LinkSecret; path: string }> = new Map([
  [`POST ${ACCEPT_PATH}`, { kind: "invite", path: ACCEPT_PATH }],
  [`POST ${GUEST_PATHS.sync}`, { kind: "link", path: GUEST_PATHS.sync }],
  [`GET ${GUEST_PATHS.file}`, { kind: "link", path: GUEST_PATHS.file }],
  [`PUT ${GUEST_PATHS.file}`, { kind: "link", path: GUEST_PATHS.file }],
]);
const PATHS: ReadonlySet<string> = new Set([ACCEPT_PATH, ...Object.values(GUEST_PATHS)]);
/** The headers of a relayed request that are read; every other one is dropped. */
const HEADERS: ReadonlySet<string> = new Set(["authorization", "content-type", "content-length", "transfer-encoding", LEVEL_HEADER]);

/** Whether the server's router would take this path for a link's own. */
export const isLinkPath = (pathname: string): boolean => PATHS.has(pathname);

/** The canonical path a session of `kind` may reach with this request, or null. Security: the target is compared as it
 * came, so one that only becomes a link's path after decoding or normalising (an escape, a dot segment, a doubled slash,
 * an absolute address) is refused rather than read a second way. */
export function relayedPath(kind: LinkSecret, method: string | undefined, target: string | undefined): string | null {
  const route = ROUTES.get(`${method} ${(target ?? "").split("?", 1)[0]}`);
  return route?.kind === kind ? route.path : null;
}

/** A file on its way in, which may take as long as its sender gives it. */
export const isRelayedFile = (req: IncomingMessage): boolean => req.method === "PUT" && relayedPath("link", req.method, req.url) === GUEST_PATHS.file;

const guestId = ({ kind, id }: RelayPeer): string => `${kind}:${id}`;
function peerOf(guest: string): RelayPeer | null {
  const [kind, id] = guest.split(":", 2);
  return (kind === "link" || kind === "invite") && id ? { kind, id } : null;
}

export interface RelayGuestsDeps {
  file: LinksFile;
  now(): number;
  /** Whether this link is still in use: its joiner may have ended it. */
  live(id: string): boolean;
  accept(ctx: Request, peer: RelayPeer): Promise<void>;
  exchange(ctx: Request, peer: RelayPeer): Promise<void>;
  evicted(peer: RelayPeer, reason: EvictReason): void;
  moved(): void;
  tooMany: string;
  /** The answer in a session whose credential was replaced. */
  replaced: string;
}

export function createRelayGuests({ file, now, live, accept, exchange, evicted, moved, tooMany, replaced }: RelayGuestsDeps) {
  let host: LinkRelayHost | null = null;
  const tries = new Map<string, { count: number; since: number; lockedUntil: number }>();
  const locked = (peer: RelayPeer) => (tries.get(guestId(peer))?.lockedUntil ?? 0) > now();
  const guest = (peer: RelayPeer, secretHash: string, keyId: Buffer, hostId: Buffer): E2EGuest => {
    const hash = Buffer.from(secretHash, "hex");
    return { id: guestId(peer), psk: linkPsk(peer.kind, hash, keyId), admHash: admissionHash(linkAdmission(peer.kind, hash, hostId)), once: peer.kind === "invite", key: secretHash };
  };
  const relayed = () => file.links.filter((one) => one.role === "inviter" && one.relayed === true && live(one.id));
  const openInvites = () => file.invites.filter((one) => one.relay === true && inviteLive(one, now()));

  const guests: LinkGuests = {
    named: (keyId, hostId) => [
      ...relayed().flatMap((one) => linkSecrets(one).map((hash) => ({ peer: { kind: "link", id: one.id } as const, hash }))),
      ...openInvites().map((one) => ({ peer: { kind: "invite", id: one.hash } as const, hash: one.hash })),
    ].filter(({ peer }) => !locked(peer)).map(({ peer, hash }) => guest(peer, hash, keyId, hostId)),
    async serve(id, req, res, key) {
      const peer = peerOf(id), path = peer && relayedPath(peer.kind, req.method, req.url);
      if (!peer || !path) { req.resume(); return json(res, 404, { error: "not found" }); }
      for (const name of Object.keys(req.headers)) if (!HEADERS.has(name)) delete req.headers[name];
      if (locked(peer)) { req.resume(); return json(res, 429, { error: tooMany }); }
      // A session that a replaced credential opened can do nothing more, and its tries must not lock the link out.
      const link = peer.kind === "link" && key !== undefined ? file.links.find((one) => one.id === peer.id) : undefined;
      if (link && !linkSecrets(link).includes(key!)) { req.resume(); return json(res, 401, { error: replaced }); }
      const url = new URL(req.url!, "http://linked-server.invalid");
      const ctx: Request = { req, res, url, path, method: req.method! };
      return peer.kind === "invite" ? accept(ctx, peer) : exchange(ctx, peer);
    },
    attach(next) { host = next; },
    moved,
    evicted(id, reason) { const peer = peerOf(id); if (peer) evicted(peer, reason); },
  };

  return {
    guests,
    descriptor(): E2EDescriptor | null {
      const current = host?.descriptor();
      return current?.h && current.r ? current : null;
    },
    links: () => relayed().length,
    inviteOpen: () => openInvites().length > 0,
    room: () => host?.room() ?? 0,
    /** This session brought a credential that is not its own. */
    failed(peer: RelayPeer): void {
      const at = now();
      for (const [id, one] of tries) if (one.lockedUntil <= at && at - one.since >= TRIES_MS) tries.delete(id);
      const entry = tries.get(guestId(peer)) ?? { count: 0, since: at, lockedUntil: 0 };
      tries.set(guestId(peer), entry);
      entry.count += 1;
      if (entry.count < FAILED_TRIES) return;
      Object.assign(entry, { count: 0, since: at, lockedUntil: at + LOCK_MS });
      host?.dropped();
    },
    removed(peer: RelayPeer): void { tries.delete(guestId(peer)); host?.removed(guestId(peer)); },
    added(): void { host?.added(); },
    dropped(): void { host?.dropped(); },
    outdated(id: string, keys: readonly string[]): void { host?.outdated(guestId({ kind: "link", id }), keys); },
  };
}
