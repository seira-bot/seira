import type { EnvironmentDescriptor } from "./environment.ts";
import type { CompanionEndpoint, PairingE2EDescriptor } from "./pairing-link.ts";
import type { BotQueuedMessages, ComputerHelpRef, GroupTask, WireBot, WireGroup, WireMessage, WireTask } from "./wire.ts";

/** The encrypted-link descriptor a paired phone is sent. `routes: "local"` restricts it to Wi-Fi and Tailscale; absent
 * means any route. */
export interface CompanionE2EDescriptor extends PairingE2EDescriptor {
  routes?: "any" | "local";
}

/** GET /api/companion/endpoints, and the body of a `companion.endpoints` frame: where a paired phone may connect. */
export interface CompanionEndpointsSnapshot {
  serverName: string;
  endpoints: CompanionEndpoint[];
  /** The desktop app's or server's release version (x.y.z, maybe with a suffix); absent from older versions. */
  version?: string;
  e2e?: CompanionE2EDescriptor;
}

/** GET /api/companion/devices: the paired phones, to read only. A phone with the admin scope gets every one, and any
 * other phone gets only itself. It names no id, address or permission. */
export interface PairedPhoneList {
  devices: Array<{
    name: string;
    /** Epoch milliseconds. */
    pairedAt: number;
    /** Epoch milliseconds. A computer or a server saves it at most once a minute. */
    lastSeenAt: number;
    /** The phone that asks. */
    you: boolean;
  }>;
  /** Which ways in are on: Same Wi-Fi, and Anywhere (the relay or the computer's HTTPS address). A server has no such
   * switches and leaves it out. */
  ways?: { wifi: boolean; anywhere: boolean };
}

/** GET /api/people/summary: who can sign in to this computer or server, to read only, for the admin scope. */
export interface PeopleSummary {
  /** `listed`: this server keeps the list. `managedElsewhere`: an organization's Admin keeps it, and `people` holds who
   * signed in here. The others have no list here, and `people` is empty: a computer that is not shared, a personal Cloud,
   * and a Team Cloud, whose people are managed elsewhere. */
  state: "listed" | "managedElsewhere" | "notShared" | "myCloud" | "teamCloud";
  people: Array<{
    /** An address, or an `@domain` entry that lets in everyone there. */
    entry: string;
    role: "admin" | "member";
    /** Epoch milliseconds, or null for someone with no device signed in now. */
    lastSeenAt: number | null;
    /** The devices signed in now. */
    devices: number;
    /** The `@domain` entry that let this person in. Absent for someone the list names. */
    via?: string;
  }>;
  /** How many people hold a place, and how many the plan allows: null for no limit. Absent where no plan applies. */
  places?: { used: number; limit: number | null };
}

/** A paired phone. A computer's companion sends its whole record; a server or Cloud sends only the first four fields. */
export interface PairedDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  cloudDesktopAccess?: boolean;
  browserControlAccess?: boolean;
  otherWorkspaces?: boolean;
  routes?: "any" | "local";
  e2eAt?: number;
}

/** POST /api/pair's body. A computer, a server and a Cloud all accept it; fields one does not know are ignored. */
export interface PairRequest {
  /** The QR's `seira_pair_` credential or the typed code. */
  credential: string;
  deviceName: string;
  /** Lets the same request, retried through another address within the pairing window, get the same reply. */
  pairRequestId?: string;
  /** The device token this phone already holds for this same computer. A computer removes that device as it pairs
   * the new one, so re-pairing never adds to its list; the new device starts with a fresh pairing's grants but keeps a
   * Wi-Fi-and-Tailscale-only restriction. A token it does not know changes nothing, and the reply never says which.
   * A server or Cloud ignores it. */
  replacesToken?: string;
}

/** POST /api/pair: 201 from a computer's companion, 200 from a server or Cloud. */
export interface PairResponse {
  token: string;
  device: PairedDevice;
  serverName: string;
  hosts?: string[];
  endpoints?: CompanionEndpoint[];
  e2e?: CompanionE2EDescriptor;
}

/** A signed-in session as the server describes it, never with its token. */
export interface PairedSession {
  id: string;
  label: string;
  scopes: Array<"admin" | "client">;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  email?: string;
  owner?: string;
  teamRole?: string;
  token?: true;
}

/** POST /api/auth/pair with a 12-character code, from a phone (no `cookie`). */
export interface AuthPairResponse {
  token: string;
  session: PairedSession;
  environment: EnvironmentDescriptor;
}

/** One page of a conversation, newest last. */
export interface WireMessagePage<Message = WireMessage> {
  messages: Message[];
  hasMore?: boolean;
  activeLeafId: string | null;
}

/** Whether someone holds a bot's computer, and the sign-in plea it stands for. */
export interface WireComputerControl {
  held: boolean;
  helpReason: string | null;
  help?: ComputerHelpRef;
}

/** GET /api/bots?messages=N: the fleet, each bot and room with the newest page of its selected conversation. */
export interface BotsResponse<Message = WireMessage> {
  bots: Array<WireBot & WireMessagePage<Message>>;
  botQueuedMessages: BotQueuedMessages;
  sections: string[];
  groups: Array<WireGroup & WireMessagePage<Message>>;
  /** By bot id. */
  computerControl: Record<string, WireComputerControl>;
  /** What this place's page does when the person's other place asks: `newBot`, it makes a new bot. */
  together?: { newBot: true };
  /** Whose answer this is: the server's environment id and the signed-in session, null for the server's own computer.
   * A client that keeps a copy files it under these, never under the address it asked. */
  servedFor?: { environmentId: string; sessionId: string | null };
}

/** One match in GET /api/search, in a bot's conversation (`botId`) or a room's (`groupId`). */
export interface SearchHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  snippet: string;
  /** Where the match starts in `snippet`, and how long it is, in UTF-16 code units. */
  matchStart: number;
  matchLength: number;
  from?: string;
  botId?: string;
  groupId?: string;
  /** The bot's or room's name. */
  name: string;
  /** The conversation's title. */
  task?: string;
  /** False for a message on a branch the conversation has left. */
  onActivePath: boolean;
}

/** GET /api/search?q=…[&threadId=…][&limit=1–100]. */
export interface SearchResponse {
  hits: SearchHit[];
}

/** One model an engine offers. */
export interface WireModelOption {
  id: string;
  label: string;
  custom?: boolean;
  provider?: string;
}

/** One AI engine set up on the server, as GET /api/instances lists it: the fields a phone reads. Each entry carries more
 * that only the desktop's settings use. */
export interface WireInstance {
  instanceId: string;
  driverKind: string;
  displayName: string;
  readOnly?: boolean;
  snapshot: {
    state: "available" | "unavailable";
    /** Why it can't be used, in plain words. */
    reason?: string;
    authenticated?: boolean;
  };
  models: { default: string; options: WireModelOption[] };
  capabilities?: { images?: boolean; effortLevels?: readonly string[] };
  access?: "subscription" | "custom" | "api";
}

/** GET /api/instances. */
export interface InstancesResponse {
  instances: WireInstance[];
}

/** Reader metadata in GET /api/config. */
export interface CompanionConfigResponse {
  /** The current caller's reaction key, as used by BugOffer.for. Absent when the reader is unknown.
   * This is read-only metadata, not an access grant. */
  readonly reader?: string;
}

/** GET /api/auth/session for a caller on this computer with no session. */
export interface LoopbackSessionResponse {
  kind: "loopback";
  scopes: ReadonlyArray<"admin" | "client">;
  environmentId: string;
  trust?: "service";
}

/** GET /api/auth/session for a signed-in session, a paired phone's included. Optional fields are absent, never false. */
export interface SignedInSessionResponse {
  kind: "session";
  id: string;
  label: string;
  scopes: ReadonlyArray<"admin" | "client">;
  expiresAt: number;
  via: "bearer" | "cookie" | "ticket";
  environmentId: string;
  email?: string;
  owner?: string;
  hosted?: true;
  cloudHome?: true;
  /** How a team member signs in again, on a team Cloud. */
  teamSignIn?: string;
  /** The person owns this server outright. */
  own?: true;
  /** What the owner's desktop lends this server by default; only with `own`. */
  lending?: Readonly<Record<string, boolean>>;
  team?: { id: string; name: string; role: "owner" | "admin" | "member" } | null;
  /** Conversations this person opened, on a team or as a guest on a personal Cloud. */
  openedThreads?: string[];
  cloudGuest?: true;
  /** Whose reactions are this person's, where several people share the workspace. */
  reactor?: string;
  /** A person without the admin scope on a desktop app its owner shares: no Board, no todos. */
  sharedDesktopMember?: true;
  /** The id on `sender` of the lines this session writes. */
  speaker?: string;
}

/** GET /api/auth/session. */
export type AuthSessionResponse = LoopbackSessionResponse | SignedInSessionResponse;

/** POST /api/bots (201): the new bot with its first conversation. */
export interface BotCreateResponse<Message = WireMessage> {
  bot: WireBot & { messages: Message[]; activeLeafId: string | null };
  /** It was made but something after that didn't take; each in plain words. */
  warnings?: string[];
  /** Made asleep: the plan's awake limit is reached. */
  paused?: true;
}

/** POST /api/bots/:id/duplicate: 201 with the copy as a BotCreateResponse, or 200 with the same copy when this key made
 * it before. The server chooses every field of the copy. Send the same key again after a lost answer. */
export interface BotDuplicateRequest {
  /** 16 to 128 letters, digits, - and _; new for each copy a person asks for. */
  retryKey: string;
}

/** PATCH /api/bots/:id. */
export interface BotUpdateResponse {
  bot: WireBot;
  /** In plain words, when the change left something behind (a server computer it moved off). */
  notice?: string;
}

/** POST /api/groups (201): the new room, with no messages yet. */
export interface RoomCreateResponse<Message = WireMessage> {
  group: WireGroup & { messages: Message[] };
}

/** PATCH /api/groups/:id and PATCH /api/groups/:id/setup. */
export interface RoomUpdateResponse {
  group: WireGroup;
}

/** POST /api/bots/:id/tasks (201) and its fork, and PATCH /api/bots/:id/tasks/:threadId. */
export interface TaskResponse {
  bot: WireBot;
  task: WireTask;
}

/** POST /api/groups/:id/tasks (201) and its fork. */
export interface RoomTaskCreateResponse {
  group: WireGroup;
  task: GroupTask;
}

/** PATCH /api/groups/:id/tasks/:threadId. */
export interface RoomTaskUpdateResponse {
  task: GroupTask;
}
