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
import { inboundLine } from "./inbound.ts";
import { chunkText, createRateQueue, createTypingRefresher, outgoingMedia, toWhatsAppText } from "./outbound.ts";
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
}

interface Entry {
  botId: string;
  key: string;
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
    } else if (kind === "uncertain") {
      log(`whatsapp agent: a reply from ${store.bot(entry.botId)?.name ?? "a bot"} may not have arrived`);
    } else {
      log("whatsapp agent: a message could not be sent");
    }
  }
  const aborts = (error: unknown) => error instanceof WaAgentError && (error.kind === "not_creator" || error.kind === "key_rejected");

  /** Sends one message to the creator. Applies what the answer means, then throws it again. */
  async function deliver(entry: Entry, payload: WaSendPayload): Promise<void> {
    const to = saved.get(entry.botId)?.creatorId;
    if (!to) return;
    try {
      await entry.messages.run(() => entry.client.sendMessage(to, payload));
    } catch (error) {
      sendFailed(entry, error);
      throw error;
    }
    if (saved.get(entry.botId)?.state === "waiting_first_message") saved.patch(entry.botId, { state: "connected" });
  }

  async function say(entry: Entry, threadId: string | undefined, key: LineKey, name?: string): Promise<void> {
    await deliver(entry, { type: "text", text: { body: line(entry.botId, threadId, key, name) } }).catch(() => undefined);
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

  async function sendFile(entry: Entry, threadId: string, file: Attachment): Promise<void> {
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
      sendFailed(entry, error);
      throw error;
    }
    const id = uploaded.id;
    const payload: WaSendPayload = media.kind === "image" ? { type: "image", image: { id } }
      : media.kind === "video" ? { type: "video", video: { id } }
      : media.kind === "audio" ? { type: "audio", audio: { id } }
      : { type: "document", document: { id, filename: name } };
    await deliver(entry, payload);
    void entry.client.deleteMedia(id).catch(() => undefined);
  }

  async function sendReply(entry: Entry, threadId: string, text: string, files: readonly Attachment[]): Promise<void> {
    try {
      for (const chunk of chunkText(toWhatsAppText(text))) await deliver(entry, { type: "text", text: { body: chunk } }).catch((error) => { if (aborts(error)) throw error; });
      for (const file of files) await sendFile(entry, threadId, file).catch((error) => { if (aborts(error)) throw error; });
    } catch {
      // The rest of the reply is dropped: the platform did not take it.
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

  function setPending(botId: string, change: (ids: string[]) => string[]): void {
    try {
      const current = saved.get(botId)?.pending ?? [];
      const next = change([...current]);
      if (next.length !== current.length || next.some((id, at) => id !== current[at])) saved.patch(botId, { pending: next });
    } catch {
      log("whatsapp agent: the saved state could not be written");
    }
  }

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
    setPending(entry.botId, (ids) => ids.filter((id) => id !== tracked.wamid));
    entry.tracked.delete(tracked.sendId);
    done.add(tracked.sendId);
    if (done.size > DONE_KEPT) done.delete(done.values().next().value as string);
    if (entry.typingFor !== tracked.wamid) return;
    const next = entry.tracked.values().next().value as Tracked | undefined;
    entry.typingFor = next?.wamid ?? null;
    if (next) entry.typing.start(next.wamid);
    else entry.typing.stop();
  }

  function settle(botId: string, sendId: string): void {
    const entry = entries.get(botId);
    const tracked = entry?.tracked.get(sendId);
    if (!entry || !tracked) return;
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
      finish(entry, tracked);
      if (reply) void sendReply(entry, tracked.threadId, reply.text, reply.files);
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
    const alive = () => entries.get(entry.botId) === entry && saved.get(entry.botId) !== null;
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
    entry.tracked.set(sendId, { sendId, wamid: message.id, threadId });
    setPending(entry.botId, (ids) => [...ids.filter((id) => id !== message.id), message.id].slice(-PENDING_KEPT));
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
    const client = clientFor(record.key);
    const statuses = createRateQueue({ now });
    const entry: Entry = {
      botId: record.botId, key: record.key, client, messages: createRateQueue({ now }), statuses, media: createRateQueue({ now }),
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
      for (const wamid of record.pending ?? []) entry.tracked.set(`wa:${wamid}`, { sendId: `wa:${wamid}`, wamid, threadId: record.threadId });
    }
    entry.poller.start();
    soon((_tracked, other) => other === entry);
  }

  const gone = (botId: string): boolean => {
    const bot = store.bot(botId);
    return !bot || bot.movedTo?.state === "moved" || Boolean(bot.home);
  };
  const moving = (botId: string): boolean => store.bot(botId)?.movedTo?.state === "moving";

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
      await deliver(entry, { type: "text", text: { body: line(botId, thread, "test") } });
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
