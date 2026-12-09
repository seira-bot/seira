// Each bot's WhatsApp agent: one poller, and the replies of its conversation sent back to the person who made the key.
// Security invariants: a message goes only to the creator id the platform gave; only files inside the attachments
// folder are uploaded; no key, person id, message id, offset or text reaches a log line, an error or an Activity row.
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
import { guardClient, outcomeOf, partsOf, retryDelayMs } from "./delivery.ts";
import type { PartOutcome, ReplyPart } from "./delivery.ts";
import { inboundLine } from "./inbound.ts";
import { createRateQueue, createTypingRefresher, outgoingMedia } from "./outbound.ts";
import { createWhatsAppAgentPoller } from "./poller.ts";
import { WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentRecord } from "./store.ts";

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
  /** A server only one person uses. Asked on every request and every start. */
  available(): boolean;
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
}

interface Tracked {
  sendId: string;
  wamid: string;
  threadId: string;
  unsettledSince?: number;
  delivering: boolean;
  /** A retry timer waits for this reply. */
  retrying: boolean;
  tries: number;
}

interface Entry {
  botId: string;
  key: string;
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
}

const STATES_TO_START = new Set(["waiting_first_message", "connected", "unreachable"]);
const DONE_KEPT = 200;
const PENDING_KEPT = 50;
const UNCERTAIN_KEPT = 50;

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
  const saved = new WhatsAppAgentStore(deps.dataDir);
  const entries = new Map<string, Entry>();
  const done = new Set<string>();
  const told = new Set<string>();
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
    entries.get(entry.botId) === entry && enabled() && deps.available() && saved.get(entry.botId) !== null && !gone(entry.botId) && !moving(entry.botId);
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

  function sendFailed(entry: Entry, error: unknown): void {
    const kind = error instanceof WaAgentError ? error.kind : null;
    if (kind === "not_creator") {
      saved.patch(entry.botId, { creatorId: undefined, state: "waiting_first_message" });
    } else if (kind === "key_rejected") {
      saved.patch(entry.botId, { state: "key_rejected" });
      void entry.poller.stop();
    } else {
      log("whatsapp agent: a message could not be sent");
    }
  }

  /** Sends one message to the creator. Throws what the platform answered. */
  async function deliver(entry: Entry, payload: WaSendPayload, requested?: () => void): Promise<void> {
    const to = saved.get(entry.botId)?.creatorId;
    if (!to) throw new WaAgentError("not_creator", "WhatsApp has no person to write to");
    await entry.messages.run(() => {
      const sending = entry.client.sendMessage(to, payload);
      requested?.();
      return sending;
    });
    if (usable(entry) && saved.get(entry.botId)?.state === "waiting_first_message") saved.patch(entry.botId, { state: "connected" });
  }

  async function say(entry: Entry, threadId: string | undefined, key: LineKey, name?: string): Promise<void> {
    if (!saved.get(entry.botId)?.creatorId) return;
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
    const media = outgoingMedia(file.mime, statSync(real).size);
    if (!media) return void (await say(entry, threadId, "tooBig", name));
    const bytes = await readFile(real);
    let uploaded: { id: string };
    try {
      uploaded = await entry.media.run(() => entry.client.uploadMedia({ bytes, mime: media.mime, filename: name }));
    } catch (error) {
      if (error instanceof WaAgentError && error.kind === "too_big") return void (await say(entry, threadId, "tooBig", name));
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

  const sentOf = (botId: string, wamid: string): number => saved.get(botId)?.pending?.find((item) => item.id === wamid)?.sent ?? 0;

  function setPending(botId: string, change: (items: Array<{ id: string; sent: number }>) => Array<{ id: string; sent: number }>, uncertain?: string): void {
    try {
      const record = saved.get(botId);
      if (!record) return;
      const current = record.pending ?? [];
      const next = change(current.map((item) => ({ ...item })));
      const patch: Partial<WhatsAppAgentRecord> = {};
      if (next.length !== current.length || next.some((item, at) => item.id !== current[at]?.id || item.sent !== current[at]?.sent)) patch.pending = next;
      if (uncertain && !(record.uncertain ?? []).includes(uncertain)) patch.uncertain = [...(record.uncertain ?? []), uncertain].slice(-UNCERTAIN_KEPT);
      if (Object.keys(patch).length) saved.patch(botId, patch);
    } catch {
      log("whatsapp agent: the saved state could not be written");
    }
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

  async function deliverReply(entry: Entry, tracked: Tracked, reply: { text: string; files: Attachment[] }): Promise<void> {
    tracked.delivering = true;
    try {
      const parts = partsOf(reply.text, reply.files);
      for (let at = sentOf(entry.botId, tracked.wamid); at < parts.length; at += 1) {
        const outcome = await sendPart(entry, tracked.threadId, parts[at]!);
        const known = outcome === "delivered" || outcome === "uncertain" || outcome === "refused";
        if (!usable(entry) || entry.tracked.get(tracked.sendId) !== tracked) {
          if (known) setPending(entry.botId, (items) => items.map((item) => (item.id === tracked.wamid ? { ...item, sent: at + 1 } : item)), outcome === "uncertain" ? tracked.wamid : undefined);
          return;
        }
        if (outcome === "cancelled") return;
        if (outcome === "stop") return finish(entry, tracked);
        if (outcome === "retry") return retryLater(entry, tracked);
        tracked.tries = 0;
        setPending(entry.botId, (items) => items.map((item) => (item.id === tracked.wamid ? { ...item, sent: at + 1 } : item)), outcome === "uncertain" ? tracked.wamid : undefined);
      }
      finish(entry, tracked);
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

  function tellOnce(tracked: Tracked, what: string): boolean {
    const path = store.activePath(tracked.threadId);
    const lines = teamSlackLines(path, tracked.sendId);
    const requestId = (lines && lines.request >= 0 ? path[lines.request]?.id : undefined) ?? tracked.sendId;
    const key = `${tracked.threadId}\n${requestId}\n${what}`;
    if (told.has(key)) return false;
    told.add(key);
    if (told.size > DONE_KEPT) told.delete(told.values().next().value as string);
    return true;
  }

  function finish(entry: Entry, tracked: Tracked): void {
    setPending(entry.botId, (items) => items.filter((item) => item.id !== tracked.wamid));
    entry.tracked.delete(tracked.sendId);
    done.add(tracked.sendId);
    if (done.size > DONE_KEPT) done.delete(done.values().next().value as string);
    releaseTyping(entry, tracked);
  }

  function releaseTyping(entry: Entry, tracked: Tracked): void {
    if (entry.typingFor !== tracked.wamid) return;
    const next = [...entry.tracked.values()].find((other) => other !== tracked && !other.delivering && !other.retrying);
    entry.typingFor = next?.wamid ?? null;
    if (next) entry.typing.start(next.wamid);
    else entry.typing.stop();
  }

  function settle(botId: string, sendId: string): void {
    const entry = entries.get(botId);
    const tracked = entry?.tracked.get(sendId);
    if (!entry || !tracked || tracked.delivering || tracked.retrying) return;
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
    finish(entry, tracked);
    if (phase.state === "failed" && tellOnce(tracked, "failed")) void say(entry, tracked.threadId, "failed");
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
    entry.abort.abort();
    entry.typing.stop();
    entry.tracked.clear();
    await entry.poller.stop();
  }

  function dropBot(botId: string): void {
    saved.remove(botId);
    void halt(botId);
  }

  function threadFor(entry: Entry): string | null {
    const record = saved.get(entry.botId);
    if (record?.threadId && store.taskByThread(entry.botId, record.threadId)) return record.threadId;
    const task = store.createTask(entry.botId, "WhatsApp", false, undefined, undefined, undefined, undefined, undefined, (made) => deps.opened?.(made.threadId));
    if (!task) return null;
    saved.patch(entry.botId, { threadId: task.threadId });
    return task.threadId;
  }

  const knownTurn = (botId: string, threadId: string, sendId: string): boolean =>
    store.activePath(threadId).some((message) => message.role === "user" && message.sendId === sendId) || queuedSteeredMessage(botId, threadId, sendId) !== null;

  async function handle(entry: Entry, message: WaInboundMessage): Promise<void> {
    if (entries.get(entry.botId) !== entry) return;
    if (!enabled() || !deps.available()) {
      log("whatsapp agent: this server does not allow WhatsApp agents now; polling stopped");
      void halt(entry.botId);
      return;
    }
    const alive = () => usable(entry);
    if (!alive() || message.type === "reaction") return;
    let statusSent = false;
    const readOnly = () => {
      if (statusSent) return;
      statusSent = true;
      void entry.statuses.run(() => entry.client.sendStatus(message.id, false)).catch(() => undefined);
    };
    const creator = saved.get(entry.botId)?.creatorId;
    if (creator && creator !== message.from) {
      log("whatsapp agent: a message from someone other than the agent's creator was dropped");
      return;
    }
    if (!creator) {
      entry.lastStatus = { id: message.id, at: now() };
      try {
        await entry.statuses.run(() => entry.client.sendStatus(message.id, true));
      } catch (error) {
        if (!alive()) return;
        log(error instanceof WaAgentError && error.kind === "not_creator"
          ? "whatsapp agent: a message from someone other than the agent's creator was dropped"
          : "whatsapp agent: a message could not be checked");
        return;
      }
      if (!alive()) return;
      saved.patch(entry.botId, { creatorId: message.from });
      statusSent = true;
    }
    saved.noteInbound(entry.botId, now());
    const sendId = `wa:${message.id}`;
    const thread = saved.get(entry.botId)?.threadId;
    if (entry.tracked.has(sendId) || done.has(sendId) || (thread && knownTurn(entry.botId, thread, sendId))) return;
    if (deps.held(entry.botId)) {
      readOnly();
      return void (await say(entry, thread, "paused"));
    }
    const result = await inboundLine(message, {
      client: entry.client,
      saveImage: (bytes, mime) => saveImage(bytes, mime),
      saveFile: (bytes, name, mime) => saveFile(once(bytes), name, mime),
      transcribe: deps.transcriber(),
    });
    if (!alive() || result.kind === "ignore") return;
    if (result.kind === "unsupported") {
      readOnly();
      return void (await say(entry, thread, "unsupported"));
    }
    const threadId = threadFor(entry);
    if (!threadId) {
      readOnly();
      return void (await say(entry, thread, "failed"));
    }
    try {
      await deps.send({ botId: entry.botId, threadId, text: result.text, sendId, trigger: { kind: "owner" }, personPresent: true, followUp: "queue" });
    } catch (error) {
      if (!alive()) return;
      if ((error as { status?: unknown } | null)?.status === 409 && /sendId/u.test(String((error as { message?: unknown }).message))) return;
      readOnly();
      return void (await say(entry, threadId, "failed"));
    }
    if (!alive()) return;
    entry.tracked.set(sendId, { sendId, wamid: message.id, threadId, delivering: false, retrying: false, tries: 0 });
    setPending(entry.botId, (items) => [...items.filter((item) => item.id !== message.id), { id: message.id, sent: 0 }].slice(-PENDING_KEPT));
    if (!statusSent) {
      entry.lastStatus = { id: message.id, at: now() };
      void entry.statuses.run(() => entry.client.sendStatus(message.id, true)).catch(() => undefined);
    }
    entry.typingFor = message.id;
    entry.typing.start(message.id);
    soon((tracked) => tracked.sendId === sendId);
  }

  function begin(record: WhatsAppAgentRecord): void {
    const existing = entries.get(record.botId);
    if (existing) {
      if (existing.key === record.key) {
        if (!existing.poller.running()) existing.poller.start();
        return;
      }
      void halt(record.botId);
    }
    ensureScrubber();
    const abort = new AbortController();
    const client = guardClient(clientFor(record.key), abort.signal, () => usable(entry));
    const statuses = createRateQueue({ now });
    const entry: Entry = {
      botId: record.botId, key: record.key, abort, client, messages: createRateQueue({ now }), statuses, media: createRateQueue({ now }),
      typingFor: null, lastStatus: null, tracked: new Map(),
      typing: createTypingRefresher({
        send: (id) => (entry.lastStatus?.id === id && now() - entry.lastStatus.at < 1_000 ? Promise.resolve() : statuses.run(() => client.sendStatus(id, true))),
      }),
      poller: createWhatsAppAgentPoller({
        botId: record.botId, client, store: saved,
        onMessages: async (messages) => {
          for (const message of messages) await handle(entry, message).catch(() => log("whatsapp agent: a message could not be handled"));
        },
        ...(deps.sleep ? { sleep: (ms: number, signal: AbortSignal) => deps.sleep!(ms, signal) } : {}),
        log,
      }),
    };
    entries.set(record.botId, entry);
    if (record.threadId) {
      for (const { id } of record.pending ?? []) entry.tracked.set(`wa:${id}`, { sendId: `wa:${id}`, wamid: id, threadId: record.threadId, delivering: false, retrying: false, tries: 0 });
    }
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
    bot: (botId) => store.bot(botId),
    store: saved,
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
      if (record.state === "used_elsewhere") saved.patch(botId, { state: record.creatorId ? "connected" : "waiting_first_message" });
      if (!deps.available() || !enabled()) return;
      begin(saved.get(botId)!);
    },
    sendTest: async (botId) => {
      const entry = entries.get(botId);
      if (!entry) throw new WaAgentError("unreachable", "WhatsApp is not running for this bot");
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
      for (const record of saved.list().slice()) {
        if (gone(record.botId)) saved.remove(record.botId);
        else if (!moving(record.botId) && STATES_TO_START.has(record.state)) begin(record);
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
