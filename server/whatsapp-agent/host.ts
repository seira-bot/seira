// Each bot's WhatsApp agent: one poller, and the replies of its conversation sent back to the person who made the key.
// Security invariants: a message goes only to the creator id the platform gave, only while that person's grant for the
// current connection exists, and only after WhatsApp confirmed that person since this connection started here, so no
// saved or restored state authorizes a message by itself; only files inside the attachments folder are uploaded; no key,
// person id, message id, offset or text reaches a log line, an error or an Activity row.
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, sep } from "node:path";

import type { AdminActionRow } from "../admin-activity.ts";
import { saveFile, saveImage } from "../attachments.ts";
import type { DirectSendInput, DirectSendReceipt } from "../direct-send.ts";
import { teamSlackLines, teamSlackPhase, TEAM_SLACK_SETTLE_MS } from "../host/team-slack-host.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createWhatsAppAgentRoutes } from "../routes/whatsapp-agent.ts";
import type { RouteHandler } from "../routes/table.ts";
import { serverLine } from "../server-lines.ts";
import type { ServerLineKey } from "../server-lines.ts";
import { onSteeredQueueChange, queuedSteeredMessage } from "../steer-queue.ts";
import type { Message, Store } from "../store.ts";
import { whatsappAgentBaseUrl, whatsappAgentPreviewEnabled } from "./config.ts";
import { createWaAgentClient, WaAgentError } from "./client.ts";
import type { WaAgentClient, WaInboundMessage, WaSendPayload } from "./client.ts";
import { DeliveryStopped, guardClient, outcomeOf, partsOf, retryDelayMs } from "./delivery.ts";
import type { PartOutcome, ReplyPart } from "./delivery.ts";
import { inboundLine } from "./inbound.ts";
import { createRateQueue, createTypingRefresher, outgoingMedia } from "./outbound.ts";
import { createWhatsAppAgentPoller } from "./poller.ts";
import { WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentNotice, WhatsAppAgentRecord } from "./store.ts";

type Timer = { unref?(): unknown };
type Attachment = NonNullable<Message["attachments"]>[number];
type Phase = ReturnType<typeof teamSlackPhase>;
const LINES = {
  test: "server.whatsappAgent.test",
  waiting: "server.whatsappAgent.waiting",
  paused: "server.whatsappAgent.paused",
  failed: "server.whatsappAgent.failed",
  tooBig: "server.whatsappAgent.tooBig",
  unsupported: "server.whatsappAgent.unsupported",
} as const satisfies Record<string, ServerLineKey>;
type LineKey = keyof typeof LINES;

export interface WhatsAppAgentHostDeps {
  dataDir: string;
  /** Only files inside this folder are ever uploaded. */
  attachmentsDir: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  store: Pick<Store, "bot" | "bots" | "taskByThread" | "createTask" | "activePath" | "onChange">;
  /** A server only one person uses. Asked on every request, every start and every message that goes out. */
  available(): boolean;
  /** The request comes from that one person. */
  owner(auth: RequestAuth): boolean;
  /** The bot is paused. */
  held(botId: string): boolean;
  send(input: DirectSendInput): Promise<DirectSendReceipt>;
  busy(botId: string, threadId: string): boolean;
  handedOn(threadId: string): boolean;
  /** A conversation this host just opened. */
  opened?(threadId: string): void;
  /** The language of the server lines in this conversation. */
  language(threadId: string | undefined): string | undefined;
  /** Speech to text for voice notes, read at each message. */
  transcriber(): ((audio: Buffer, mime: string) => Promise<string | null>) | null;
  /** Settings → Activity. */
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: unknown) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  log?: (line: string) => void;
  /** The saved agents. The data folder's file when absent. */
  saved?: WhatsAppAgentStore;
}

type Progress = { sent: number; sending?: boolean; uncertain?: boolean };
type Handled = "done" | "again";

interface Tracked {
  sendId: string;
  wamid: string;
  threadId: string;
  unsettledSince?: number;
  delivering: boolean;
  /** A retry timer waits for this reply. */
  retrying: boolean;
  tries: number;
  /** What the saved state must say about this reply when the last write of it failed. */
  owed?: Progress;
  /** The person is owed this line in place of a reply. */
  notice?: WhatsAppAgentNotice;
}

interface Entry {
  botId: string;
  key: string;
  connection: string;
  abort: AbortController;
  client: WaAgentClient;
  poller: ReturnType<typeof createWhatsAppAgentPoller>;
  messages: ReturnType<typeof createRateQueue>;
  statuses: ReturnType<typeof createRateQueue>;
  media: ReturnType<typeof createRateQueue>;
  typing: ReturnType<typeof createTypingRefresher>;
  typingFor: string | null;
  lastStatus: { id: string; at: number } | null;
  tracked: Map<string, Tracked>;
  /** A message waits because too many replies are owed. */
  full: boolean;
  /** A poll since the start proved the key: until then no reply, line or typing goes out. */
  verified: boolean;
  /** The saved person that WhatsApp confirmed since this entry started: until then nothing goes to them. */
  person: string | null;
  confirming: boolean;
  confirmTries: number;
  /** A conversation made for this person whose number could not be saved. */
  unsavedThread: { threadId: string; creatorId: string } | null;
}

const STATES_TO_START = new Set(["waiting_first_message", "connected", "unreachable"]);
const DONE_KEPT = 200;
const PENDING_KEPT = 50;
const UNCERTAIN_KEPT = 50;
/** Tries of a message that keeps failing before its person gets the failed line. */
const FAILED_TRIES = 3;

async function* once(bytes: Buffer): AsyncIterable<Uint8Array> {
  yield bytes;
}

export function createWhatsAppAgentHost(deps: WhatsAppAgentHostDeps): {
  routes: RouteHandler;
  start(): void;
  stop(): void;
} {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const store = deps.store;
  const saved = deps.saved ?? new WhatsAppAgentStore(deps.dataDir);
  const entries = new Map<string, Entry>();
  const done = new Set<string>();
  const told = new Set<string>();
  const strikes = new Map<string, number>();
  /** A connection that must stop, whose stopped state could not be saved yet: it stays stopped until it is. */
  const unsaved = new Map<string, { connection: string | undefined; patch: Partial<Omit<WhatsAppAgentRecord, "botId">>; tries: number }>();
  /** A connection whose removal could not be saved: it stays stopped until a new key replaces it or the process ends. */
  const unremoved = new Map<string, string | undefined>();
  const timers = new Set<Timer>();
  let removeScrubber: (() => void) | null = null;
  let started = false;

  const enabled = () => whatsappAgentPreviewEnabled(env);
  const gone = (botId: string): boolean => {
    const bot = store.bot(botId);
    return !bot || bot.movedTo?.state === "moved" || Boolean(bot.home);
  };
  const moving = (botId: string): boolean => store.bot(botId)?.movedTo?.state === "moving";
  /** The one rule for every outgoing call and every result that comes back: false means do nothing more. */
  const usable = (entry: Entry): boolean =>
    entries.get(entry.botId) === entry && enabled() && deps.available() && saved.get(entry.botId)?.connection === entry.connection && !gone(entry.botId) && !moving(entry.botId);
  /** The saved creator, while their grant is known to exist. */
  const bound = (record: WhatsAppAgentRecord | null | undefined): string | undefined =>
    record?.creatorId && saved.granted(record.connection, record.creatorId) ? record.creatorId : undefined;
  /** The person this entry may write to now: saved, granted, and confirmed by WhatsApp since the entry started. */
  const personOf = (entry: Entry): string | undefined => {
    const record = saved.get(entry.botId);
    return record?.connection === entry.connection && entry.person !== null && bound(record) === entry.person ? entry.person : undefined;
  };
  /** The saved creator's grant is known to be gone, or no creator is saved: what was owed to them ends. */
  const ended = (entry: Entry): boolean => {
    const record = saved.get(entry.botId);
    return !record?.creatorId || record.connection !== entry.connection || saved.grantGone(record.connection, record.creatorId);
  };
  const clearTimer = deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const later = (run: () => void, ms: number) => {
    const timer: Timer = (deps.setTimer ?? ((fn, wait) => setTimeout(fn, wait)))(() => { timers.delete(timer); run(); }, ms);
    timer.unref?.();
    timers.add(timer);
  };
  const clientFor = (key: string): WaAgentClient =>
    createWaAgentClient({ baseUrl: whatsappAgentBaseUrl(env), key, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });

  function ensureScrubber(): void {
    removeScrubber ??= addHeldSecretScrubber((text) => saved.secretValues().filter((value) => value.length >= 4).reduce((safe, value) => (safe.includes(value) ? safe.split(value).join(HELD_SECRET_MASK) : safe), text));
  }

  const line = (botId: string, threadId: string | undefined, key: LineKey, name?: string): string =>
    serverLine(deps.language(threadId), LINES[key], { bot: store.bot(botId)?.name ?? "", name: name ?? "" });

  /** Writes the saved state. False when the write failed. */
  function persist(botId: string, patch: Partial<Omit<WhatsAppAgentRecord, "botId">>): boolean {
    try {
      saved.patch(botId, patch);
      return true;
    } catch {
      log("whatsapp agent: the saved state could not be written");
      return false;
    }
  }

  function untrackAll(entry: Entry): void {
    entry.tracked.clear();
    entry.typing.stop();
    entry.typingFor = null;
  }

  /**
   * Ends what a connection owes: its grants go first, then the change is saved. When the write fails, the bot stops and
   * stays stopped, and the change is written again later; it starts again only once the change is saved.
   */
  function endConnection(entry: Entry, patch: Partial<Omit<WhatsAppAgentRecord, "botId">>): boolean {
    entry.person = null;
    if (!saved.revoke(entry.connection)) log("whatsapp agent: a connection's grant could not be deleted");
    if (saved.get(entry.botId)?.connection !== entry.connection) return true;
    if (persist(entry.botId, patch)) return true;
    unsaved.set(entry.botId, { connection: entry.connection, patch, tries: 0 });
    void halt(entry.botId);
    writeLater(entry.botId);
    return false;
  }

  function writeLater(botId: string): void {
    const slot = unsaved.get(botId);
    if (!slot) return;
    slot.tries += 1;
    later(() => {
      if (unsaved.get(botId) !== slot) return;
      if (saved.get(botId)?.connection !== slot.connection) return void unsaved.delete(botId);
      if (!persist(botId, slot.patch)) return writeLater(botId);
      unsaved.delete(botId);
      const record = saved.get(botId);
      if (record && started && enabled() && deps.available() && !gone(botId) && !moving(botId) && STATES_TO_START.has(record.state)) begin(record);
    }, retryDelayMs(slot.tries));
  }

  /** A refused key ends the connection: it owes no reply, and a new key starts a new one. */
  function revoke(entry: Entry): void {
    if (entries.get(entry.botId) !== entry) return;
    endConnection(entry, { state: "key_rejected", pending: [] });
    void halt(entry.botId);
  }

  function sendFailed(entry: Entry, error: unknown): void {
    const kind = error instanceof WaAgentError ? error.kind : null;
    if (kind === "not_creator") {
      // WhatsApp no longer knows this person as the creator: replies owed to them never go to whoever writes next.
      if (endConnection(entry, { creatorId: undefined, state: "waiting_first_message", pending: [] })) untrackAll(entry);
    } else if (kind === "key_rejected") {
      revoke(entry);
    } else {
      log("whatsapp agent: a message could not be sent");
    }
  }

  type Owed = NonNullable<WhatsAppAgentRecord["pending"]>[number];
  /** An owed reply belongs to this connection and to its saved person. Sending needs more: see personOf. */
  const belongs = (record: WhatsAppAgentRecord, item: Owed): boolean =>
    Boolean(record.connection) && item.connection === record.connection && item.to !== undefined && item.to === record.creatorId;

  /**
   * Sends one message to the person this entry may write to now. Throws what the platform answered; a person who is
   * not confirmed yet throws DeliveryStopped, so the message waits.
   */
  async function deliver(entry: Entry, payload: WaSendPayload, requested?: () => void): Promise<void> {
    if (!usable(entry)) throw new WaAgentError("unreachable", "WhatsApp is not running for this bot");
    const to = personOf(entry);
    if (!to) throw ended(entry) ? new WaAgentError("not_creator", "WhatsApp has no person to write to") : new DeliveryStopped();
    await entry.messages.run(() => {
      if (!usable(entry) || personOf(entry) !== to) throw new WaAgentError("unreachable", "WhatsApp is not running for this bot");
      const sending = entry.client.sendMessage(to, payload);
      requested?.();
      return sending;
    });
    if (usable(entry) && saved.get(entry.botId)?.state === "waiting_first_message") persist(entry.botId, { state: "connected" });
  }

  async function say(entry: Entry, threadId: string | undefined, key: LineKey, name?: string): Promise<void> {
    if (!personOf(entry)) return;
    try {
      await deliver(entry, { type: "text", text: { body: line(entry.botId, threadId, key, name) } });
    } catch (error) {
      if (usable(entry)) sendFailed(entry, error);
    }
  }

  function insideAttachments(path: string): string | null {
    try {
      const real = realpathSync(path);
      const root = realpathSync(deps.attachmentsDir);
      return real.startsWith(root + sep) ? real : null;
    } catch {
      return null;
    }
  }

  type Part = ReplyPart<Attachment>;

  async function sendFile(entry: Entry, threadId: string, file: Attachment, requested?: () => void): Promise<void> {
    const name = ("name" in file && file.name) || basename(file.path);
    const real = insideAttachments(file.path);
    if (!real) return;
    const tooBig = () => deliver(entry, { type: "text", text: { body: line(entry.botId, threadId, "tooBig", name) } }, requested);
    const media = outgoingMedia(file.mime, statSync(real).size);
    if (!media) return tooBig();
    const bytes = await readFile(real);
    let uploaded: { id: string };
    try {
      uploaded = await entry.media.run(() => entry.client.uploadMedia({ bytes, mime: media.mime, filename: name }));
    } catch (error) {
      if (error instanceof WaAgentError && error.kind === "too_big") return tooBig();
      throw error;
    }
    const id = uploaded.id;
    const payload: WaSendPayload = media.kind === "image" ? { type: "image", image: { id } }
      : media.kind === "video" ? { type: "video", video: { id } }
      : media.kind === "audio" ? { type: "audio", audio: { id } }
      : { type: "document", document: { id, filename: name } };
    try {
      await deliver(entry, payload, requested);
    } finally {
      void entry.client.deleteMedia(id).catch(() => undefined);
    }
  }

  async function sendPart(entry: Entry, threadId: string, part: Part): Promise<PartOutcome> {
    let requested = false;
    const mark = () => { requested = true; };
    try {
      if (part.kind === "text") await deliver(entry, { type: "text", text: { body: part.text } }, mark);
      else await sendFile(entry, threadId, part.file, mark);
      return "delivered";
    } catch (error) {
      // A message request that a halt cut off may still have reached WhatsApp, so it is never sent again.
      if (!usable(entry)) return requested ? "uncertain" : "cancelled";
      const outcome = outcomeOf(error);
      if (outcome === "stop") sendFailed(entry, error);
      else if (outcome === "uncertain") log(`whatsapp agent: a reply from ${store.bot(entry.botId)?.name ?? "a bot"} may not have arrived`);
      else if (outcome === "refused") log("whatsapp agent: a part of a reply could not be sent");
      return outcome;
    }
  }

  /** Saves how far a reply got. The saved count never goes back. */
  function writeProgress(entry: Entry, wamid: string, next: Progress): "ok" | "gone" | "failed" {
    const botId = entry.botId;
    const record = saved.get(botId);
    const items = record?.pending ?? [];
    const current = items.find((item) => item.id === wamid);
    if (!record || !current || record.connection !== entry.connection || !belongs(record, current)) return "gone";
    const ahead = current.sent > next.sent;
    const sent = ahead ? current.sent : next.sent;
    const sending = ahead ? current.sending === true : next.sending === true;
    const flag = next.uncertain === true && !(record.uncertain ?? []).includes(wamid);
    if (sent === current.sent && sending === (current.sending === true) && !flag) return "ok";
    const { sending: _was, ...kept } = current;
    const patch: Partial<WhatsAppAgentRecord> = {
      pending: items.map((item) => (item === current ? { ...kept, sent, ...(sending ? { sending: true as const } : {}) } : item)),
    };
    if (flag) patch.uncertain = [...(record.uncertain ?? []), wamid].slice(-UNCERTAIN_KEPT);
    return persist(botId, patch) ? "ok" : "failed";
  }

  /** The next part to send. A part whose result was never saved may have reached WhatsApp: it counts as sent, uncertain. */
  function nextPart(entry: Entry, tracked: Tracked): number | "gone" | "failed" {
    if (tracked.owed) {
      const wrote = writeProgress(entry, tracked.wamid, tracked.owed);
      if (wrote !== "ok") return wrote;
      tracked.owed = undefined;
    }
    const record = saved.get(entry.botId);
    const item = record?.pending?.find((other) => other.id === tracked.wamid);
    if (!record || !item || !belongs(record, item)) return "gone";
    if (!item.sending) return item.sent;
    log(`whatsapp agent: a reply from ${store.bot(entry.botId)?.name ?? "a bot"} may not have arrived`);
    const wrote = writeProgress(entry, tracked.wamid, { sent: item.sent + 1, uncertain: true });
    return wrote === "ok" ? item.sent + 1 : wrote;
  }

  function retryLater(entry: Entry, tracked: Tracked): void {
    tracked.tries += 1;
    tracked.retrying = true;
    later(() => {
      tracked.retrying = false;
      if (entry.tracked.get(tracked.sendId) !== tracked || !usable(entry)) return;
      settle(entry.botId, tracked.sendId);
    }, retryDelayMs(tracked.tries));
  }

  /** Each part is marked as started in the saved state before it goes out, and is sent only when that write succeeds. */
  async function deliverReply(entry: Entry, tracked: Tracked, reply: { text: string; files: Attachment[] }): Promise<void> {
    tracked.delivering = true;
    const current = () => usable(entry) && entry.tracked.get(tracked.sendId) === tracked;
    try {
      const parts = partsOf(reply.text, reply.files);
      while (current()) {
        const at = nextPart(entry, tracked);
        if (at === "failed") return retryLater(entry, tracked);
        if (at === "gone" || at >= parts.length) return finish(entry, tracked);
        const marked = writeProgress(entry, tracked.wamid, { sent: at, sending: true });
        if (marked === "gone") return finish(entry, tracked);
        if (marked === "failed") return retryLater(entry, tracked);
        const outcome = await sendPart(entry, tracked.threadId, parts[at]!);
        if (outcome === "stop") {
          if (current()) finish(entry, tracked);
          return;
        }
        tracked.owed = { sent: outcome === "cancelled" || outcome === "retry" ? at : at + 1, uncertain: outcome === "uncertain" };
        const wrote = writeProgress(entry, tracked.wamid, tracked.owed);
        if (wrote !== "failed") tracked.owed = undefined;
        if (!current()) return;
        if (wrote === "failed" || outcome === "retry" || outcome === "cancelled") return retryLater(entry, tracked);
        tracked.tries = 0;
      }
    } finally {
      tracked.delivering = false;
    }
  }

  function replyOf(path: readonly Message[], sendId: string): { text: string; files: Attachment[] } | null {
    const lines = teamSlackLines(path, sendId);
    if (!lines || lines.request < 0 || lines.request !== lines.at) return null;
    const after = path.slice(lines.request + 1);
    const next = after.findIndex((message) => message.role === "user" && !message.steered);
    const run = next < 0 ? after : after.slice(0, next);
    const reply = run.findLast((message) => message.role === "bot" && message.kind === "text" && message.turnTerminal);
    if (!reply) return null;
    const turn = reply.turnId ?? reply.sentInTurn;
    const said = turn ? run.filter((message) => message.role === "bot" && message.kind === "text" && (message.turnId ?? message.sentInTurn) === turn) : [reply];
    const files = said.flatMap((message) => message.attachments ?? []).filter((file) => file.kind !== "image" || !file.fromTool);
    return { text: reply.text ?? "", files: files.filter((file, at) => files.findIndex((other) => other.path === file.path) === at) };
  }

  const phaseOf = (entry: Entry, tracked: Tracked): Phase => {
    if (!store.taskByThread(entry.botId, tracked.threadId)) return { state: "stopped" };
    return teamSlackPhase(store.activePath(tracked.threadId), tracked.sendId, {
      queued: queuedSteeredMessage(entry.botId, tracked.threadId, tracked.sendId) !== null,
      busy: deps.busy(entry.botId, tracked.threadId),
      handedOn: deps.handedOn(tracked.threadId),
    });
  };

  function tellKey(tracked: Tracked, what: string): string {
    const path = store.activePath(tracked.threadId);
    const lines = teamSlackLines(path, tracked.sendId);
    const requestId = (lines && lines.request >= 0 ? path[lines.request]?.id : undefined) ?? tracked.sendId;
    return `${tracked.threadId}\n${requestId}\n${what}`;
  }

  function remember(key: string): void {
    told.add(key);
    if (told.size > DONE_KEPT) told.delete(told.values().next().value as string);
  }

  function tellOnce(tracked: Tracked, what: string): boolean {
    const key = tellKey(tracked, what);
    if (told.has(key)) return false;
    remember(key);
    return true;
  }

  function markDone(sendId: string): void {
    done.add(sendId);
    if (done.size > DONE_KEPT) done.delete(done.values().next().value as string);
  }

  /** The reply is closed only once the saved state no longer owes it; until then it stays tracked and is closed again later. */
  function finish(entry: Entry, tracked: Tracked): void {
    const record = saved.get(entry.botId);
    const items = record?.connection === entry.connection ? record.pending ?? [] : [];
    if (items.some((item) => item.id === tracked.wamid) && !persist(entry.botId, { pending: items.filter((item) => item.id !== tracked.wamid) })) {
      tracked.tries += 1;
      tracked.retrying = true;
      later(() => {
        tracked.retrying = false;
        if (entry.tracked.get(tracked.sendId) === tracked) finish(entry, tracked);
      }, retryDelayMs(tracked.tries));
      return;
    }
    entry.tracked.delete(tracked.sendId);
    markDone(tracked.sendId);
    releaseTyping(entry, tracked);
    if (entry.full) {
      entry.full = false;
      entry.poller.wake();
    }
  }

  function releaseTyping(entry: Entry, tracked: Tracked): void {
    if (entry.typingFor !== tracked.wamid) return;
    const next = [...entry.tracked.values()].find((other) => other !== tracked && !other.delivering && !other.retrying);
    entry.typingFor = next?.wamid ?? null;
    if (next) entry.typing.start(next.wamid);
    else entry.typing.stop();
  }

  /**
   * The person WhatsApp just confirmed for this connection: their grant and the saved state are written and synced
   * again before anything goes to them. False when that could not be saved.
   */
  function bind(entry: Entry, person: string): boolean {
    try {
      saved.grant(entry.connection, person);
    } catch {
      log("whatsapp agent: the saved state could not be written");
      return false;
    }
    if (!persist(entry.botId, { creatorId: person }) || bound(saved.get(entry.botId)) !== person) return false;
    entry.person = person;
    return true;
  }

  /**
   * Asks WhatsApp whether the saved person is still this agent's creator, with a read status on their own message.
   * Until it answers yes, nothing goes to them; a refusal ends what the connection owes them.
   */
  async function confirm(entry: Entry, tracked: Tracked): Promise<void> {
    const person = bound(saved.get(entry.botId));
    if (entry.confirming || !person || !usable(entry)) return;
    entry.confirming = true;
    let confirmed = false;
    try {
      await entry.statuses.run(() => entry.client.sendStatus(tracked.wamid, false));
      confirmed = usable(entry) && bound(saved.get(entry.botId)) === person && bind(entry, person);
    } catch (error) {
      if (!usable(entry)) return;
      const kind = error instanceof WaAgentError ? error.kind : null;
      if (kind === "not_creator" || kind === "key_rejected") return sendFailed(entry, error);
      log("whatsapp agent: the person could not be checked");
    } finally {
      entry.confirming = false;
    }
    if (!usable(entry)) return;
    if (!confirmed) {
      entry.confirmTries += 1;
      return later(() => soon((_tracked, other) => other === entry), retryDelayMs(entry.confirmTries));
    }
    entry.confirmTries = 0;
    soon((_tracked, other) => other === entry);
  }

  function settle(botId: string, sendId: string): void {
    const entry = entries.get(botId);
    const tracked = entry?.tracked.get(sendId);
    if (!entry || !tracked || !entry.verified || tracked.delivering || tracked.retrying) return;
    if (!personOf(entry)) {
      if (!usable(entry)) return;
      if (!ended(entry)) return void confirm(entry, tracked);
      return sendFailed(entry, new WaAgentError("not_creator", "WhatsApp has no person to write to"));
    }
    if (tracked.notice) {
      if (usable(entry)) void deliverReply(entry, tracked, { text: line(botId, tracked.threadId || undefined, tracked.notice), files: [] });
      return;
    }
    let phase = phaseOf(entry, tracked);
    if (phase === "unsettled") {
      const since = tracked.unsettledSince ?? now();
      tracked.unsettledSince = since;
      if (now() - since < TEAM_SLACK_SETTLE_MS) return later(() => settle(botId, sendId), TEAM_SLACK_SETTLE_MS - (now() - since) + 50);
      phase = { state: "failed" };
    }
    tracked.unsettledSince = undefined;
    if (phase.state === "running") {
      if (entry.typingFor === null) {
        entry.typingFor = tracked.wamid;
        entry.typing.start(tracked.wamid);
      }
      return;
    }
    if (phase.state === "waiting") {
      if (entry.typingFor === tracked.wamid) {
        entry.typing.stop();
        entry.typingFor = null;
      }
      const card = store.activePath(tracked.threadId).findLast((message) => message.card);
      if (tellOnce(tracked, `waiting:${card?.card?.requestId ?? card?.id ?? "waiting"}`)) void say(entry, tracked.threadId, "waiting");
      return;
    }
    if (phase.state === "completed") {
      const reply = replyOf(store.activePath(tracked.threadId), sendId);
      if (!reply) return finish(entry, tracked);
      releaseTyping(entry, tracked);
      if (usable(entry)) void deliverReply(entry, tracked, reply);
      return;
    }
    const failed = phase.state === "failed" ? tellKey(tracked, "failed") : null;
    if (failed && !told.has(failed)) return turnToNotice(entry, tracked, failed);
    finish(entry, tracked);
  }

  /** A failed turn: its owed reply becomes the failed line, saved before it goes out. */
  function turnToNotice(entry: Entry, tracked: Tracked, tellAs: string): void {
    const record = saved.get(entry.botId);
    const item = record?.pending?.find((other) => other.id === tracked.wamid);
    if (!record || !item || !belongs(record, item)) return finish(entry, tracked);
    const notice = { id: item.id, sent: 0, connection: item.connection, to: item.to, notice: "failed" as const };
    if (!persist(entry.botId, { pending: record.pending!.map((other) => (other === item ? notice : other)) })) return retryLater(entry, tracked);
    remember(tellAs);
    tracked.notice = "failed";
    releaseTyping(entry, tracked);
    settle(entry.botId, tracked.sendId);
  }

  /** Saves that the person is owed this line for a message, then sends it like a reply. False when it could not be saved. */
  function oweNotice(entry: Entry, messageId: string, notice: WhatsAppAgentNotice, threadId: string | undefined): boolean {
    const record = saved.get(entry.botId);
    const to = bound(record);
    if (!record || !to || record.connection !== entry.connection) return false;
    const items = (record.pending ?? []).filter((item) => belongs(record, item) && item.id !== messageId);
    if (items.length >= PENDING_KEPT) {
      entry.full = true;
      log("whatsapp agent: too many replies are still owed, so new messages wait");
      return false;
    }
    if (!persist(entry.botId, { pending: [...items, { id: messageId, sent: 0, connection: entry.connection, to, notice }] })) return false;
    track(entry, messageId, threadId ?? "", notice);
    soon((tracked) => tracked.sendId === `wa:${messageId}`);
    return true;
  }

  const pending = new Set<string>();
  function soon(match: (tracked: Tracked, entry: Entry) => boolean): void {
    for (const entry of entries.values()) {
      for (const tracked of entry.tracked.values()) {
        if (!match(tracked, entry)) continue;
        const key = `${entry.botId}\n${tracked.sendId}`;
        if (pending.has(key)) continue;
        pending.add(key);
        setImmediate(() => { pending.delete(key); settle(entry.botId, tracked.sendId); });
      }
    }
  }

  async function halt(botId: string): Promise<void> {
    const entry = entries.get(botId);
    if (!entry) return;
    entries.delete(botId);
    entry.person = null;
    entry.abort.abort();
    entry.typing.stop();
    entry.tracked.clear();
    await entry.poller.stop();
  }

  /** Throws when the removal could not be saved; the connection then stays stopped. */
  function removeSaved(botId: string, undo: boolean): WhatsAppAgentRecord | null {
    const connection = saved.get(botId)?.connection;
    try {
      return undo ? saved.removeForUndo(botId) : saved.remove(botId);
    } catch (error) {
      unremoved.set(botId, connection);
      log("whatsapp agent: a removal could not be saved; the bot stays stopped");
      throw error;
    }
  }

  function dropBot(botId: string): void {
    void halt(botId);
    try {
      removeSaved(botId, false);
    } catch {}
  }

  /** The conversation of the person who writes now. A person never gets another person's conversation. */
  function threadFor(entry: Entry): string | null | "again" {
    const record = saved.get(entry.botId);
    const person = bound(record);
    if (!record || !person) return "again";
    if (record.threadId && record.threadCreatorId === person && store.taskByThread(entry.botId, record.threadId)) return record.threadId;
    const unsaved = entry.unsavedThread;
    const threadId = unsaved?.creatorId === person && store.taskByThread(entry.botId, unsaved.threadId) ? unsaved.threadId
      : store.createTask(entry.botId, "WhatsApp", false, undefined, undefined, undefined, undefined, undefined, (made) => deps.opened?.(made.threadId))?.threadId;
    if (!threadId) return null;
    if (!persist(entry.botId, { threadId, threadCreatorId: person })) {
      entry.unsavedThread = { threadId, creatorId: person };
      return "again";
    }
    entry.unsavedThread = null;
    return threadId;
  }

  function track(entry: Entry, wamid: string, threadId: string, notice?: WhatsAppAgentNotice): void {
    const sendId = `wa:${wamid}`;
    const known = entry.tracked.get(sendId);
    if (known) {
      if (notice) known.notice = notice;
      return;
    }
    entry.tracked.set(sendId, { sendId, wamid, threadId, delivering: false, retrying: false, tries: 0, ...(notice ? { notice } : {}) });
  }

  const knownTurn = (botId: string, threadId: string, sendId: string): boolean =>
    store.activePath(threadId).some((message) => message.role === "user" && message.sendId === sendId) || queuedSteeredMessage(botId, threadId, sendId) !== null;

  /** Owed lines, and owed replies whose turn started. Any other one waits for its message: the offset moves only after a turn starts. */
  const recovered = (record: WhatsAppAgentRecord): Owed[] =>
    (record.pending ?? []).filter((item) => belongs(record, item) && (item.notice !== undefined || (record.threadId !== undefined && knownTurn(record.botId, record.threadId, `wa:${item.id}`))));

  /**
   * "done": the message needs nothing more, or its turn is accepted and its reply is in the saved state.
   * "again": nothing about it is settled; the poller keeps the offset and the message comes again.
   */
  async function handle(entry: Entry, message: WaInboundMessage): Promise<Handled> {
    if (entries.get(entry.botId) !== entry) return "again";
    if (!enabled() || !deps.available()) {
      log("whatsapp agent: this server does not allow WhatsApp agents now; polling stopped");
      void halt(entry.botId);
      return "again";
    }
    const alive = () => usable(entry);
    if (!alive()) return "again";
    if (message.type === "reaction") return "done";
    const sendId = `wa:${message.id}`;
    let statusSent = false;
    const readOnly = () => {
      if (statusSent) return;
      statusSent = true;
      void entry.statuses.run(() => entry.client.sendStatus(message.id, false)).catch(() => undefined);
    };
    const handled = (): Handled => {
      markDone(sendId);
      try {
        if (alive()) saved.noteInbound(entry.botId, now());
      } catch {
        log("whatsapp agent: the saved state could not be written");
      }
      return "done";
    };
    const noticed = (notice: WhatsAppAgentNotice, threadId: string | undefined): Handled => {
      readOnly();
      return oweNotice(entry, message.id, notice, threadId) ? handled() : "again";
    };
    const known = ended(entry) ? undefined : saved.get(entry.botId)?.creatorId;
    if (known && known !== message.from) {
      log("whatsapp agent: a message from someone other than the agent's creator was dropped");
      return "done";
    }
    if (!personOf(entry)) {
      try {
        await entry.statuses.run(() => entry.client.sendStatus(message.id, false));
      } catch (error) {
        if (!alive()) return "again";
        if (error instanceof WaAgentError && error.kind === "not_creator") {
          if (known) sendFailed(entry, error);
          log("whatsapp agent: a message from someone other than the agent's creator was dropped");
          return "done";
        }
        log("whatsapp agent: a message could not be checked");
        return "again";
      }
      if (!alive() || !bind(entry, message.from)) return "again";
      statusSent = true;
    }
    const record = saved.get(entry.botId);
    const item = record?.pending?.find((other) => other.id === message.id && belongs(record, other));
    const owed = item !== undefined;
    if (done.has(sendId)) return "done";
    if (item?.notice) {
      track(entry, message.id, record?.threadId ?? "", item.notice);
      soon((tracked) => tracked.sendId === sendId);
      return "done";
    }
    if (record?.threadId && knownTurn(entry.botId, record.threadId, sendId)) {
      if (owed && !entry.tracked.has(sendId)) {
        track(entry, message.id, record.threadId);
        soon((tracked) => tracked.sendId === sendId);
      }
      return "done";
    }
    if (deps.held(entry.botId)) return noticed("paused", record?.threadId);
    const result = await inboundLine(message, {
      client: entry.client,
      saveImage: (bytes, mime) => saveImage(bytes, mime),
      saveFile: (bytes, name, mime) => saveFile(once(bytes), name, mime),
      transcribe: deps.transcriber(),
    });
    if (!alive()) return "again";
    if (result.kind === "ignore") return handled();
    if (result.kind === "unsupported") return noticed("unsupported", record?.threadId);
    const threadId = threadFor(entry);
    if (threadId === "again") return "again";
    if (threadId === null) return noticed("failed", record?.threadId);
    if (!owed) {
      const latest = saved.get(entry.botId);
      const to = bound(latest);
      if (!latest || !to || latest.connection !== entry.connection) return "again";
      const items = (latest.pending ?? []).filter((other) => belongs(latest, other) && other.id !== message.id);
      if (items.length >= PENDING_KEPT) {
        entry.full = true;
        log("whatsapp agent: too many replies are still owed, so new messages wait");
        return "again";
      }
      if (!persist(entry.botId, { pending: [...items, { id: message.id, sent: 0, connection: entry.connection, to }] })) return "again";
    }
    try {
      await deps.send({ botId: entry.botId, threadId, text: result.text, sendId, trigger: { kind: "owner" }, personPresent: true, followUp: "queue" });
    } catch (error) {
      if (!alive()) return "again";
      const status = (error as { status?: unknown } | null)?.status;
      const taken = status === 409 && /sendId/u.test(String((error as { message?: unknown }).message));
      // Only a refusal says that no turn started. Any other error may have started one: its reply stays owed.
      if (!taken && !(typeof status === "number" && status >= 400 && status < 500)) throw error;
      if (!taken) return noticed("failed", threadId);
    }
    if (!alive()) return "again";
    track(entry, message.id, threadId);
    if (!statusSent) {
      entry.lastStatus = { id: message.id, at: now() };
      void entry.statuses.run(() => entry.client.sendStatus(message.id, true)).catch(() => undefined);
    }
    entry.typingFor = message.id;
    entry.typing.start(message.id);
    soon((tracked) => tracked.sendId === sendId);
    return handled();
  }

  /** Unexpected errors count as nothing settled; after a few tries the person gets the failed line instead. */
  async function struck(entry: Entry, message: WaInboundMessage): Promise<Handled> {
    log("whatsapp agent: a message could not be handled");
    const tries = (strikes.get(message.id) ?? 0) + 1;
    strikes.delete(message.id);
    if (tries < FAILED_TRIES) {
      strikes.set(message.id, tries);
      if (strikes.size > DONE_KEPT) strikes.delete(strikes.keys().next().value as string);
      return "again";
    }
    const record = saved.get(entry.botId);
    if (!usable(entry) || !record) return "again";
    const sendId = `wa:${message.id}`;
    if (record.threadId && knownTurn(entry.botId, record.threadId, sendId)) {
      if (record.pending?.some((item) => item.id === message.id && belongs(record, item))) {
        track(entry, message.id, record.threadId);
        soon((tracked) => tracked.sendId === sendId);
      }
      return "done";
    }
    if (record.creatorId !== message.from) {
      log("whatsapp agent: a message from a person who is not checked was dropped");
      return "done";
    }
    if (!oweNotice(entry, message.id, "failed", record.threadId)) return "again";
    markDone(sendId);
    return "done";
  }

  function begin(given: WhatsAppAgentRecord): void {
    const hold = unsaved.get(given.botId);
    if (hold) {
      if (hold.connection === given.connection) return;
      unsaved.delete(given.botId);
    }
    if (unremoved.has(given.botId)) {
      if (unremoved.get(given.botId) === given.connection) return;
      unremoved.delete(given.botId);
    }
    if (!given.connection && !persist(given.botId, { connection: randomBytes(16).toString("hex"), pending: [] })) return;
    const record = given.connection ? given : saved.get(given.botId);
    if (!record?.connection) return;
    const connection = record.connection;
    const lost = record.creatorId !== undefined && saved.grantGone(connection, record.creatorId);
    const kept = (record.pending ?? []).filter((item) => !lost && belongs(record, item));
    if (lost || kept.length !== (record.pending ?? []).length) {
      log("whatsapp agent: replies owed to an ended connection or person were dropped");
      persist(record.botId, { pending: kept, ...(lost ? { creatorId: undefined, ...(record.state === "connected" ? { state: "waiting_first_message" as const } : {}) } : {}) });
    }
    const existing = entries.get(record.botId);
    if (existing) {
      if (existing.key === record.key && existing.connection === connection) {
        if (!existing.poller.running()) existing.poller.start();
        return;
      }
      void halt(record.botId);
    }
    ensureScrubber();
    const abort = new AbortController();
    const client = guardClient(clientFor(record.key), abort.signal, () => usable(entry));
    const statuses = createRateQueue({ now });
    const scoped = {
      get: (botId: string) => { const current = saved.get(botId); return current?.connection === connection ? current : null; },
      patch: (botId: string, patch: Partial<Omit<WhatsAppAgentRecord, "botId">>) => (saved.get(botId)?.connection === connection ? saved.patch(botId, patch) : null),
    };
    const entry: Entry = {
      botId: record.botId, key: record.key, connection, abort, client, messages: createRateQueue({ now }), statuses, media: createRateQueue({ now }),
      typingFor: null, lastStatus: null, tracked: new Map(), full: false, verified: false, person: null, confirming: false, confirmTries: 0, unsavedThread: null,
      typing: createTypingRefresher({
        send: (id) => (entry.lastStatus?.id === id && now() - entry.lastStatus.at < 1_000 ? Promise.resolve() : statuses.run(() => client.sendStatus(id, true))),
      }),
      poller: createWhatsAppAgentPoller({
        botId: record.botId, client, store: scoped,
        onMessages: async (messages) => {
          for (const message of messages) {
            let result: Handled;
            try {
              result = await handle(entry, message);
            } catch {
              result = await struck(entry, message);
            }
            if (result === "again") return false;
            strikes.delete(message.id);
          }
          return true;
        },
        onPolled: () => {
          if (entry.verified) return;
          entry.verified = true;
          soon((_tracked, other) => other === entry);
        },
        onKeyRejected: () => revoke(entry),
        ...(deps.sleep ? { sleep: (ms: number, signal: AbortSignal) => deps.sleep!(ms, signal) } : {}),
        log,
      }),
    };
    entries.set(record.botId, entry);
    for (const item of recovered(saved.get(record.botId) ?? record)) track(entry, item.id, record.threadId ?? "", item.notice);
    entry.poller.start();
    soon((_tracked, other) => other === entry);
  }

  store.onChange((change) => {
    if (change.type === "bot.deleted") {
      if (saved.get(change.botId)) dropBot(change.botId);
      return;
    }
    if (change.type === "bot") {
      const record = saved.get(change.botId);
      if (record && gone(change.botId)) return dropBot(change.botId);
      if (record && moving(change.botId)) void halt(change.botId);
      else if (record && started && !entries.has(change.botId) && enabled() && deps.available() && STATES_TO_START.has(record.state)) begin(record);
      else soon((_tracked, entry) => entry.botId === change.botId);
    } else if (change.type === "message" || change.type === "message.patch" || change.type === "thread" || change.type === "thread.deleted") {
      soon((tracked) => tracked.threadId === change.threadId);
    }
  });
  onSteeredQueueChange(() => soon(() => true));

  const routes = createWhatsAppAgentRoutes({
    enabled,
    available: deps.available,
    owner: deps.owner,
    bot: (botId) => store.bot(botId),
    store: {
      get: (botId) => saved.get(botId),
      put: (record) => saved.put(record),
      patch: (botId, patch) => saved.patch(botId, patch),
      remove: (botId) => removeSaved(botId, false),
      removeForUndo: (botId) => removeSaved(botId, true),
      restore: (botId) => saved.restore(botId),
      canUndo: (botId) => saved.canUndo(botId),
    },
    probe: async (key) => {
      const { nextOffset } = await clientFor(key).pollUpdates({ timeout: 0 });
      return { nextOffset };
    },
    now,
    begin: (botId) => {
      const record = saved.get(botId);
      if (record && enabled() && deps.available()) begin(record);
    },
    halt,
    check: (botId) => {
      const record = saved.get(botId);
      const entry = entries.get(botId);
      if (!record) return;
      if (entry?.poller.running()) return entry.poller.wake();
      if (record.state === "used_elsewhere") persist(botId, { state: bound(record) ? "connected" : "waiting_first_message" });
      if (!deps.available() || !enabled()) return;
      begin(saved.get(botId)!);
    },
    sendTest: async (botId) => {
      const entry = entries.get(botId);
      if (!entry) throw new WaAgentError("unreachable", "WhatsApp is not running for this bot");
      if (!personOf(entry) && !ended(entry)) throw new WaAgentError("not_creator", "WhatsApp has not confirmed the person since the start");
      const thread = saved.get(botId)?.threadId;
      try {
        await deliver(entry, { type: "text", text: { body: line(botId, thread, "test") } });
      } catch (error) {
        if (usable(entry)) sendFailed(entry, error);
        throw error;
      }
    },
    record: deps.record,
  });

  return {
    routes,
    start() {
      if (!enabled() || !deps.available()) return;
      started = true;
      saved.pruneGrants();
      for (const botId of unsaved.keys()) writeLater(botId);
      for (const record of saved.list().slice()) {
        if (gone(record.botId)) {
          try {
            removeSaved(record.botId, false);
          } catch {}
        } else if (!moving(record.botId) && STATES_TO_START.has(record.state)) begin(record);
      }
    },
    stop() {
      started = false;
      removeScrubber?.();
      removeScrubber = null;
      for (const timer of timers) clearTimer(timer);
      timers.clear();
      Array.from(entries.keys()).forEach((botId) => void halt(botId));
    },
  };
}
