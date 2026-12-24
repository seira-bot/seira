import { useCallback, useEffect, useState, useSyncExternalStore, type SetStateAction } from "react";
import type { FollowUp } from "../../shared/follow-up.js";
import { isAttachment, type Attachment } from "./composer-attachments.js";
import { DRAFT_KEYS, DRAFT_WORKSPACE_KEY, draftEntry, type DraftKey } from "./draft-storage.js";

const [KEY, ATTACHMENTS_KEY, SEND_IDS_KEY, CHANNEL_MODES_KEY] = DRAFT_KEYS;

/** The environment id of the server whose drafts are open; null until a server says which one it is. */
let workspace: string | null = null;
const workspaceListeners = new Set<() => void>();
export const draftWorkspace = () => workspace;
/** A draft id in memory: local workspaces share one address, and a copied workspace has the same bot and thread ids. */
const keyOf = (id: string) => (workspace === null ? id : `${workspace}\n${id}`);
function splitKey(key: string): [workspace: string | null, id: string] {
  const at = key.indexOf("\n");
  return at === -1 ? [null, key] : [key.slice(0, at), key.slice(at + 1)];
}

/** The workspace that took what this page wrote before it knew one. */
let firstWorkspace: string | null = null;

/** For work that ends later: runs its result in the workspace that is open now, also after a switch. */
export function keepDraftWorkspace(from = workspace): <T>(work: () => T) => T {
  return (work) => {
    const id = from ?? firstWorkspace;
    return id === null ? work() : inWorkspace(id, work);
  };
}

function inWorkspace<T>(id: string, work: () => T): T {
  const open = workspace;
  workspace = id;
  try {
    return work();
  } finally {
    workspace = open;
  }
}

// Outside React, so a late failure from an unmounted composer cannot overwrite a newer draft.
const draftRevisions = new Map<string, number>();
const replyDrafts = new Map<string, string>();
/** What the message box does with the next message: "chat" sends it as it is, any other is the mode its chip names. */
export type ChannelMode = "chat" | "goal" | "learn" | "document" | "sheet" | "whiteboard";
const MODES: readonly ChannelMode[] = ["goal", "learn", "document", "sheet", "whiteboard"];
const storedMode = (value: unknown): ChannelMode => MODES.find((mode) => mode === value) ?? "chat";
type DraftRestore = { text: string; attachments: Attachment[]; channelMode?: ChannelMode };
type DraftRestoreListener = (draft: DraftRestore) => void;
const restoreListeners = new Map<string, Set<DraftRestoreListener>>();
const channelModeListeners = new Map<string, Set<() => void>>();
const attachmentPendingCounts = new Map<string, number>();
const attachmentPendingListeners = new Map<string, Set<() => void>>();
export interface FailedComposerSend {
  id: string;
  sendId: string;
  text: string;
  requestText: string;
  replyToId?: string;
  threadId: string;
  channelMode?: ChannelMode;
  /** Bot ids picked from the @ list. */
  mentions?: string[];
  followUp?: FollowUp;
  /** When the work that this message was sent into began. */
  turn?: number;
}
type FailedComposerSendInput = Omit<FailedComposerSend, "id">;
export interface ComposerSendSnapshot extends FailedComposerSendInput {
  draftId: string;
  revision: number;
  /** `draftWorkspace()` when it was sent. */
  workspace?: string | null;
  attachments: Attachment[];
}
const failedSends = new Map<string, FailedComposerSend[]>();
const failedSendListeners = new Map<string, Set<(sends: FailedComposerSend[]) => void>>();
type RestoredSend = { sendId: string; requestText?: string };
/** Undefined is a draft without a send id, also when storage refused to forget it. */
const restoredSends = new Map<string, RestoredSend | undefined>();
let failedSendSequence = 0;

type Values = Record<string, unknown>;
type Store = Pick<Storage, "getItem" | "setItem"> | undefined;

// localStorage can be unavailable or reject writes (private browsing, a full quota); memory answers every read.
const fallbackTextDrafts = new Map<string, string>();
const fallbackAttachmentDrafts = new Map<string, Attachment[]>();
const textDraftsByStore = new WeakMap<object, Map<string, string>>();
const attachmentDraftsByStore = new WeakMap<object, Map<string, Attachment[]>>();
const fallbackChannelModes = new Map<string, ChannelMode>();
const channelModesByStore = new WeakMap<object, Map<string, ChannelMode>>();

function memoryFor<T>(
  store: Store,
  stored: WeakMap<object, Map<string, T>>,
  fallback: Map<string, T>,
): Map<string, T> {
  if (!store) return fallback;
  const key = store as object;
  const existing = stored.get(key);
  if (existing) return existing;
  const created = new Map<string, T>();
  stored.set(key, created);
  return created;
}

function read(store: Store, key: DraftKey, of = workspace): Values {
  try {
    const raw = store?.getItem(draftEntry(key, of));
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Values) : {};
  } catch {
    return {};
  }
}

/** False when storage did not take the values. */
function write(store: Store, key: DraftKey, values: Values, of = workspace): boolean {
  try {
    store?.setItem(draftEntry(key, of), JSON.stringify(values));
    return store !== undefined;
  } catch {
    return false;
  }
}

/** Keeps one draft's value, or drops it when undefined. */
function keep(store: Store, key: DraftKey, id: string, value: unknown): void {
  const values = read(store, key);
  if (value === undefined) delete values[id];
  else values[id] = value;
  write(store, key, values);
}

export function getDraft(store: Store, id: string): string {
  const memory = memoryFor(store, textDraftsByStore, fallbackTextDrafts), key = keyOf(id);
  if (memory.has(key)) return memory.get(key)!;
  const text = read(store, KEY)[id];
  const value = typeof text === "string" ? text : "";
  memory.set(key, value);
  return value;
}

export function setDraft(store: Store, id: string, text: string): void {
  memoryFor(store, textDraftsByStore, fallbackTextDrafts).set(keyOf(id), text);
  if (store) saveDraftLater(store, keyOf(id));
}

const SAVE_DELAY_MS = 500;
const unsavedDrafts = new Map<NonNullable<Store>, Set<string>>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const page = (globalThis as { window?: Partial<EventTarget> }).window;
page?.addEventListener?.("blur", saveDrafts);
page?.addEventListener?.("pagehide", saveDrafts);

function saveDraftLater(store: NonNullable<Store>, key: string): void {
  const keys = unsavedDrafts.get(store) ?? new Set<string>();
  keys.add(key);
  unsavedDrafts.set(store, keys);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveDrafts, SAVE_DELAY_MS);
}

function saveDrafts(): void {
  settleLeftovers();
  clearTimeout(saveTimer);
  for (const [store, keys] of unsavedDrafts) {
    const memory = memoryFor(store, textDraftsByStore, fallbackTextDrafts);
    for (const of of new Set(Array.from(keys, (key) => splitKey(key)[0]))) {
      const mine = [...keys].filter((key) => splitKey(key)[0] === of);
      const drafts = read(store, KEY, of);
      for (const key of mine) {
        const text = memory.get(key), id = splitKey(key)[1];
        if (text) drafts[id] = text;
        else delete drafts[id];
      }
      if (write(store, KEY, drafts, of)) for (const key of mine) keys.delete(key);
    }
    if (keys.size === 0) unsavedDrafts.delete(store);
  }
}

export function getDraftChannelMode(store: Store, id: string): ChannelMode {
  const memory = memoryFor(store, channelModesByStore, fallbackChannelModes), key = keyOf(id);
  if (memory.has(key)) return memory.get(key)!;
  const mode = storedMode(read(store, CHANNEL_MODES_KEY)[id]);
  memory.set(key, mode);
  return mode;
}

export function setDraftChannelMode(store: Store, id: string, mode: ChannelMode): void {
  memoryFor(store, channelModesByStore, fallbackChannelModes).set(keyOf(id), mode);
  keep(store, CHANNEL_MODES_KEY, id, mode === "chat" ? undefined : mode);
}

export function getDraftAttachments(store: Store, id: string): Attachment[] {
  const memory = memoryFor(store, attachmentDraftsByStore, fallbackAttachmentDrafts), key = keyOf(id);
  if (memory.has(key)) return [...memory.get(key)!];
  const attachments = read(store, ATTACHMENTS_KEY)[id];
  const value = Array.isArray(attachments) ? attachments.filter(isAttachment) : [];
  memory.set(key, value);
  return [...value];
}

// Blob URLs exist only for this document: persist only upload-complete attachments.
function durable(attachments: Attachment[]): Attachment[] | undefined {
  const kept = attachments.flatMap((attachment): Attachment[] => {
    if (attachment.kind !== "image") return [attachment];
    if (!attachment.path || attachment.uploading) return [];
    return [{ kind: "image", id: attachment.id, path: attachment.path, name: attachment.name, size: attachment.size, mime: attachment.mime }];
  });
  return kept.length > 0 ? kept : undefined;
}

export function setDraftAttachments(store: Store, id: string, attachments: Attachment[]): void {
  memoryFor(store, attachmentDraftsByStore, fallbackAttachmentDrafts).set(keyOf(id), [...attachments]);
  keep(store, ATTACHMENTS_KEY, id, durable(attachments));
}

export function rememberReplyDraft(threadId: string, messageId: string): void {
  replyDrafts.set(threadId, messageId);
}

export function replyDraft(threadId: string): string | undefined {
  return replyDrafts.get(threadId);
}

export function clearReplyDraft(threadId: string): void {
  replyDrafts.delete(threadId);
}

export function selectReplyDraft(draftId: string, threadId: string, messageId: string): void {
  markDraftEdited(draftId);
  rememberReplyDraft(threadId, messageId);
}

export function discardReplyDraft(draftId: string, threadId: string): void {
  markDraftEdited(draftId);
  clearReplyDraft(threadId);
}

function resolveReplyMessage<T extends { id: string }>(threadId: string, messages: T[]): T | null {
  const replyId = replyDraft(threadId);
  return replyId ? (messages.find((message) => message.id === replyId) ?? null) : null;
}

export function useReplyDraft<T extends { id: string }>(
  threadId: string,
  draftId: string,
  messages: T[],
) {
  const [replyState, setReplyState] = useState<{ threadId: string; message: T | null }>(() => ({
    threadId,
    message: resolveReplyMessage(threadId, messages),
  }));
  const replyTo =
    replyState.threadId === threadId
      ? replyState.message
      : resolveReplyMessage(threadId, messages);

  useEffect(() => {
    setReplyState((current) => {
      if (current.threadId === threadId && current.message) return current;
      return { threadId, message: resolveReplyMessage(threadId, messages) };
    });
  }, [messages, threadId]);

  const selectReply = useCallback((message: T) => {
    selectReplyDraft(draftId, threadId, message.id);
    setReplyState({ threadId, message });
  }, [draftId, threadId]);

  const clearReply = useCallback(() => {
    discardReplyDraft(draftId, threadId);
    setReplyState({ threadId, message: null });
  }, [draftId, threadId]);

  const consumeReply = useCallback(() => {
    clearReplyDraft(threadId);
    setReplyState({ threadId, message: null });
  }, [threadId]);

  const restoreReply = useCallback((message: T, targetThreadId: string) => {
    const currentId = replyDraft(targetThreadId);
    if (currentId && currentId !== message.id) return;
    // Persist before touching React state: this view may have unmounted mid-request.
    rememberReplyDraft(targetThreadId, message.id);
    if (threadId === targetThreadId) {
      setReplyState((current) =>
        current.threadId === targetThreadId && current.message
          ? current
          : { threadId: targetThreadId, message },
      );
    }
  }, [threadId]);

  return { replyTo, selectReply, clearReply, consumeReply, restoreReply };
}

export function draftRevision(draftId: string): number {
  return draftRevisions.get(draftId) ?? 0;
}

export function markDraftEdited(draftId: string): void {
  rememberSend(draftId, undefined);
  draftRevisions.set(draftId, draftRevision(draftId) + 1);
}

export function restoredSendId(draftId: string): string | undefined {
  return restoredSend(draftId)?.sendId;
}

export function restoredRequestText(draftId: string): string | undefined {
  return restoredSend(draftId)?.requestText;
}

function restoredSend(draftId: string): RestoredSend | undefined {
  const key = keyOf(draftId);
  if (restoredSends.has(key)) return restoredSends.get(key);
  const send = sendOf(read(getStore(), SEND_IDS_KEY)[draftId]);
  restoredSends.set(key, send);
  return send;
}

function sendOf(stored: unknown): RestoredSend | undefined {
  if (!stored || (typeof stored !== "string" && typeof stored !== "object")) return undefined;
  const value = typeof stored === "string" ? { sendId: stored } : stored as Record<string, unknown>;
  if (typeof value.sendId !== "string" || (value.requestText !== undefined && typeof value.requestText !== "string")) return undefined;
  return { sendId: value.sendId, requestText: value.requestText };
}

function rememberSend(draftId: string, send: RestoredSend | undefined): void {
  const store = getStore();
  restoredSends.set(keyOf(draftId), send);
  keep(store, SEND_IDS_KEY, draftId, send);
}

export function restoreComposerDraft(id: string, draft: DraftRestore): void {
  const store = getStore();
  setDraft(store, id, draft.text);
  setDraftAttachments(store, id, draft.attachments);
  setDraftChannelMode(store, id, draft.channelMode ?? "chat");
  for (const listener of restoreListeners.get(keyOf(id)) ?? []) listener(draft);
}

export function appendComposerDraft(id: string, text: string): void {
  const store = getStore();
  const current = getDraft(store, id);
  markDraftEdited(id);
  restoreComposerDraft(id, {
    text: current ? `${current}\n\n${text}` : text,
    attachments: getDraftAttachments(store, id),
    channelMode: getDraftChannelMode(store, id),
  });
}

export function prependComposerDraft(id: string, text: string): void {
  const store = getStore();
  const current = getDraft(store, id);
  markDraftEdited(id);
  restoreComposerDraft(id, {
    text: current.trim() ? `${text}\n\n${current}` : text,
    attachments: getDraftAttachments(store, id),
    channelMode: getDraftChannelMode(store, id),
  });
}

/** Leads the draft with `text` once: asking again does not stack it. */
export function leadComposerDraft(id: string, text: string): void {
  if (!getDraft(getStore(), id).startsWith(text)) prependComposerDraft(id, text);
}

export function appendDraftAttachments(id: string, additions: Attachment[]): void {
  if (additions.length === 0) return;
  markDraftEdited(id);
  const store = getStore();
  const draft = {
    text: getDraft(store, id),
    attachments: [...getDraftAttachments(store, id), ...additions],
  };
  setDraftAttachments(store, id, draft.attachments);
  for (const listener of restoreListeners.get(keyOf(id)) ?? []) listener(draft);
}

export function replaceDraftAttachment(
  id: string,
  attachmentId: string,
  replacement: Attachment | null,
): boolean {
  const store = getStore();
  const current = getDraftAttachments(store, id);
  const index = current.findIndex((attachment) => attachment.id === attachmentId);
  if (index === -1) return false;
  const attachments = replacement
    ? current.map((attachment, at) => (at === index ? replacement : attachment))
    : current.filter((_, at) => at !== index);
  const draft = { text: getDraft(store, id), attachments };
  setDraftAttachments(store, id, attachments);
  for (const listener of restoreListeners.get(keyOf(id)) ?? []) listener(draft);
  return true;
}

export function changeDraftAttachmentPending(id: string, pending: boolean): void {
  const previous = attachmentPendingCounts.get(id) ?? 0;
  const next = pending ? previous + 1 : Math.max(0, previous - 1);
  if (next === previous) return;
  if (next > 0) attachmentPendingCounts.set(id, next);
  else attachmentPendingCounts.delete(id);
  for (const listener of attachmentPendingListeners.get(id) ?? []) listener();
}

function subscribeToAttachmentPending(id: string, listener: () => void): () => void {
  const listeners = attachmentPendingListeners.get(id) ?? new Set<() => void>();
  listeners.add(listener);
  attachmentPendingListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) attachmentPendingListeners.delete(id);
  };
}

export function isDraftAttachmentPending(id: string): boolean {
  return (attachmentPendingCounts.get(id) ?? 0) > 0;
}

export function useDraftAttachmentPending(id: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribeToAttachmentPending(id, listener),
    [id],
  );
  const snapshot = useCallback(() => isDraftAttachmentPending(id), [id]);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

function subscribeToDraftRestores(id: string, listener: DraftRestoreListener): () => void {
  const key = keyOf(id);
  const listeners = restoreListeners.get(key) ?? new Set<DraftRestoreListener>();
  listeners.add(listener);
  restoreListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) restoreListeners.delete(key);
  };
}

function publishFailedSends(id: string): void {
  const sends = failedComposerSends(id);
  for (const listener of failedSendListeners.get(keyOf(id)) ?? []) listener(sends);
}

export function failedComposerSends(id: string): FailedComposerSend[] {
  return failedSends.get(keyOf(id)) ?? [];
}

export function rememberFailedComposerSend(
  id: string,
  input: FailedComposerSendInput,
): FailedComposerSend {
  const failed = { ...input, id: `${Date.now().toString(36)}-${++failedSendSequence}` };
  failedSends.set(keyOf(id), [...failedComposerSends(id), failed]);
  publishFailedSends(id);
  return failed;
}

export function recoverFailedComposerSend(sent: ComposerSendSnapshot): "restored" | "outbox" {
  const from = sent.workspace === undefined ? workspace : sent.workspace ?? firstWorkspace;
  if (from && from !== workspace) return inWorkspace(from, () => recoverFailedComposerSend(sent));
  if (draftRevision(sent.draftId) !== sent.revision) {
    rememberFailedComposerSend(sent.draftId, {
      sendId: sent.sendId,
      text: sent.text,
      requestText: sent.requestText,
      replyToId: sent.replyToId,
      threadId: sent.threadId,
      channelMode: sent.channelMode,
      mentions: sent.mentions,
      followUp: sent.followUp,
      turn: sent.turn,
    });
    return "outbox";
  }
  markDraftEdited(sent.draftId);
  restoreComposerDraft(sent.draftId, {
    text: sent.text,
    attachments: sent.attachments,
    channelMode: sent.channelMode,
  });
  // The response may have vanished after the server accepted it: the next Send reuses this identity.
  const retry = { sendId: sent.sendId, requestText: sent.requestText };
  rememberSend(sent.draftId, retry);
  return "restored";
}

export function forgetFailedComposerSend(id: string, failedId: string): void {
  const remaining = failedComposerSends(id).filter((failed) => failed.id !== failedId);
  if (remaining.length > 0) failedSends.set(keyOf(id), remaining);
  else failedSends.delete(keyOf(id));
  publishFailedSends(id);
}

export function useFailedComposerSends(id: string): FailedComposerSend[] {
  const open = useDraftWorkspace();
  const [sends, setSends] = useState(() => failedComposerSends(id));
  useEffect(() => {
    const key = keyOf(id);
    setSends(failedComposerSends(id));
    const listeners = failedSendListeners.get(key) ?? new Set<(next: FailedComposerSend[]) => void>();
    listeners.add(setSends);
    failedSendListeners.set(key, listeners);
    return () => {
      listeners.delete(setSends);
      if (listeners.size === 0) failedSendListeners.delete(key);
    };
  }, [id, open]);
  return sends;
}

// With storage blocked the localStorage getter itself throws, and `typeof` doesn't shield it.
function getStore(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function useDraftWorkspace(): string | null {
  return useSyncExternalStore((listener) => {
    workspaceListeners.add(listener);
    return () => { workspaceListeners.delete(listener); };
  }, draftWorkspace, draftWorkspace);
}

/** Opens the drafts of the server with this environment id. The first one a page opens also takes the drafts kept
 * without one: what an earlier version saved, and what this page wrote before the server answered. */
export function openDraftWorkspace(environmentId: string): void {
  if (environmentId === workspace) return;
  const store = getStore();
  saveDrafts();
  firstWorkspace ??= environmentId;
  if (workspace === null) adoptUnplacedDrafts(store, environmentId);
  workspace = environmentId;
  try {
    store?.setItem(DRAFT_WORKSPACE_KEY, environmentId);
  } catch {
  }
  for (const listener of Array.from(workspaceListeners)) listener();
}

const joinedMode = (here: ChannelMode, old: ChannelMode): ChannelMode => (here === "goal" || old === "goal" ? "goal" : here === "chat" ? old : here);
const hasBlock = (draft: string, text: string) => `\n\n${draft}\n\n`.includes(`\n\n${text}\n\n`);
const draftIn = (store: Store, id: string) => ({
  text: getDraft(store, id), files: getDraftAttachments(store, id), mode: getDraftChannelMode(store, id), send: restoredSend(id), failed: failedComposerSends(id),
});

type Draft = ReturnType<typeof draftIn>;
/** A draft's values in the order of `DRAFT_KEYS`, as storage holds them; undefined is no entry. */
const storedValues = ({ text, files, mode, send }: Draft): unknown[] => [text || undefined, durable(files), send, mode === "chat" ? undefined : mode];
const plainDraft = ([text, files, send, mode]: unknown[]): Draft => ({
  text: typeof text === "string" ? text : "", files: Array.isArray(files) ? files.filter(isAttachment) : [], send: sendOf(send), mode: storedMode(mode), failed: [],
});

function adoptUnplacedDrafts(store: Storage | undefined, environmentId: string): void {
  const inMemory = [
    memoryFor(store, textDraftsByStore, fallbackTextDrafts), memoryFor(store, attachmentDraftsByStore, fallbackAttachmentDrafts),
    memoryFor(store, channelModesByStore, fallbackChannelModes), restoredSends, failedSends,
  ].flatMap((drafts) => [...drafts.keys()]).filter((key) => splitKey(key)[0] === null);
  const plain = plainDrafts(store), ids = new Set([...inMemory, ...plain.flatMap((values) => Object.keys(values))]);
  const unplaced = Array.from(ids, (id) => ({ id, ...draftIn(store, id) }));
  inWorkspace(environmentId, () => { for (const { id, ...draft } of unplaced) mergeDraft(store, id, draft); });
  if (store) {
    const taken = inWorkspace(environmentId, () => Array.from(ids, (id) => [id, { raw: rawDraft(plain, id), text: getDraft(store, id) }] as const));
    leftovers = { store, workspace: environmentId, taken: new Map(taken.filter(([, { raw }]) => raw !== "")) };
  }
  saveDrafts();
}

/** Adds `old` to the open workspace's draft of the same chat, and loses nothing of either. */
function mergeDraft(store: Store, id: string, old: Draft): void {
  if (old.failed.length > 0) failedSends.set(keyOf(id), [...failedComposerSends(id), ...old.failed]);
  const here = draftIn(store, id), hasOld = old.text !== "" || old.files.length > 0, hasHere = here.text !== "" || here.files.length > 0;
  if (!hasOld && (hasHere || old.mode === "chat")) return;
  const added = old.files.filter((file) => !here.files.some((one) => one.id === file.id)), files = [...here.files, ...added];
  const text = here.text === "" ? old.text : old.text === "" || hasBlock(here.text, old.text) ? here.text : `${here.text}\n\n${old.text}`;
  const mode = hasHere ? joinedMode(here.mode, old.mode) : old.mode;
  const changed = text !== here.text || added.length > 0 || mode !== here.mode;
  // A send id stands for one exact request.
  const same = hasOld && text === old.text && files.length === old.files.length && mode === old.mode;
  const send = (changed ? undefined : here.send) ?? (same ? old.send : undefined);
  if (text !== here.text) setDraft(store, id, text);
  if (added.length > 0) setDraftAttachments(store, id, files);
  if (mode !== here.mode) setDraftChannelMode(store, id, mode);
  if (send !== here.send) rememberSend(id, send);
}

/** Drafts without a workspace that are still in storage after `workspace` took them: their raw values then, and the
 * text they became. */
let leftovers: { store: Storage; workspace: string; taken: Map<string, { raw: string; text: string }> } | null = null;
const plainDrafts = (store: Store) => DRAFT_KEYS.map((key) => read(store, key, null));
const rawDraft = (plain: Values[], id: string) => (plain.some((values) => id in values) ? JSON.stringify(plain.map((values) => values[id])) : "");

/** Drops each leftover once storage holds what became of it: until then it is the only copy that outlives the page. */
function settleLeftovers(): void {
  if (!leftovers) return;
  const { store, taken } = leftovers;
  inWorkspace(leftovers.workspace, () => {
    const plain = plainDrafts(store), unsaved = unsavedDrafts.get(store);
    for (const [id, { raw, text }] of taken) {
      const now = rawDraft(plain, id);
      if (now === raw) continue;
      if (now === "") {
        // Another tab settled it, so this tab saves only what was typed here since.
        taken.delete(id);
        if (getDraft(store, id) === text) unsaved?.delete(keyOf(id));
        continue;
      }
      mergeDraft(store, id, plainDraft(plain.map((values) => values[id])));
      const draft = draftIn(store, id);
      taken.set(id, { raw: now, text: draft.text });
      for (const listener of restoreListeners.get(keyOf(id)) ?? []) listener({ text: draft.text, attachments: draft.files });
    }
    const drafts = Array.from(taken.keys(), (id) => ({ id, values: storedValues(draftIn(store, id)) })), refused = new Set<string>();
    DRAFT_KEYS.forEach((key, at) => {
      const stored = read(store, key), due = drafts.filter(({ id, values }) => JSON.stringify(stored[id]) !== JSON.stringify(values[at]));
      for (const { id, values } of due) stored[id] = values[at];
      if (due.length > 0 && !write(store, key, stored)) for (const { id } of due) refused.add(id);
    });
    const settled = drafts.map(({ id }) => id).filter((id) => !refused.has(id));
    DRAFT_KEYS.forEach((key, at) => {
      const left = Object.fromEntries(Object.entries(plain[at]!).filter(([id]) => !settled.includes(id))), count = Object.keys(left).length;
      if (count === Object.keys(plain[at]!).length) return;
      if (count === 0) store.removeItem(draftEntry(key, null));
      else if (!write(store, key, left, null)) return;
      plain[at] = left;
    });
    for (const id of settled) {
      unsaved?.delete(keyOf(id));
      const raw = rawDraft(plain, id);
      if (raw === "") taken.delete(id);
      else taken.set(id, { raw, text: getDraft(store, id) });
    }
  });
  if (taken.size === 0) leftovers = null;
}

/** A draft's channel mode, the same in every place that shows it: the composer's chip and the bot panel's switch. */
export function useComposerChannelMode(id: string): [ChannelMode, (next: SetStateAction<ChannelMode>) => void] {
  const store = getStore(), open = useDraftWorkspace();
  const [mode, setMode] = useState(() => getDraftChannelMode(store, id));
  useEffect(() => {
    const sync = () => setMode(getDraftChannelMode(store, id));
    const unsubscribe = subscribeToDraftRestores(id, sync);
    const key = keyOf(id);
    const listeners = channelModeListeners.get(key) ?? new Set<() => void>();
    listeners.add(sync);
    channelModeListeners.set(key, listeners);
    sync();
    return () => {
      unsubscribe();
      listeners.delete(sync);
      if (listeners.size === 0 && channelModeListeners.get(key) === listeners) channelModeListeners.delete(key);
    };
  }, [id, store, open]);
  const set = useCallback((next: SetStateAction<ChannelMode>) => {
    const value = typeof next === "function" ? next(getDraftChannelMode(store, id)) : next;
    setDraftChannelMode(store, id, value);
    setMode(value);
    for (const listener of Array.from(channelModeListeners.get(keyOf(id)) ?? [])) listener();
  }, [id, store]);
  return [mode, set];
}

export function useDraft(id: string, legacyId?: string): [string, (next: string) => void] {
  const store = getStore(), open = useDraftWorkspace();
  const [text, setText] = useState(() => {
    const current = getDraft(store, id);
    if (current || !legacyId) return current;
    const legacy = getDraft(store, legacyId);
    if (!legacy) return "";
    setDraft(store, id, legacy);
    setDraft(store, legacyId, "");
    return legacy;
  });
  const set = useCallback(
    (next: string) => {
      setText(next);
      setDraft(store, id, next);
    },
    [store, id],
  );
  useEffect(() => {
    const unsubscribe = subscribeToDraftRestores(id, (draft) => setText(draft.text));
    // A rejected request may have restored storage between this mount's init and its listener attaching.
    setText(getDraft(store, id));
    return () => {
      unsubscribe();
      saveDrafts();
    };
  }, [id, store, open]);
  return [text, set];
}

export function useComposerDraft(
  id: string,
  legacyId?: string,
): [
  string,
  (next: string) => void,
  Attachment[],
  (next: SetStateAction<Attachment[]>) => void,
] {
  const store = getStore(), open = useDraftWorkspace();
  const [text, setText] = useDraft(id, legacyId);
  const [attachments, setAttachmentState] = useState(() => {
    const current = getDraftAttachments(store, id);
    if (current.length > 0 || !legacyId) return current;
    const legacy = getDraftAttachments(store, legacyId);
    if (legacy.length === 0) return [];
    setDraftAttachments(store, id, legacy);
    setDraftAttachments(store, legacyId, []);
    return legacy;
  });
  useEffect(() => {
    const unsubscribe = subscribeToDraftRestores(id, (draft) => setAttachmentState(draft.attachments));
    setAttachmentState(getDraftAttachments(store, id));
    return unsubscribe;
  }, [id, store, open]);
  const setAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      if (typeof next !== "function") {
        // Persist before rendering: this component may have unmounted while the request ran.
        setDraftAttachments(store, id, next);
        setAttachmentState(next);
        return;
      }
      setAttachmentState((previous) => {
        const value = next(previous);
        setDraftAttachments(store, id, value);
        return value;
      });
    },
    [store, id],
  );
  return [text, setText, attachments, setAttachments];
}

/** True when the composer of `id` holds no text, no attachment, no upload in progress and no send that failed and waits for a retry. */
export function composerDraftIsEmpty(id: string): boolean {
  const store = getStore();
  return !getDraft(store, id).trim() && getDraftAttachments(store, id).length === 0 && failedComposerSends(id).length === 0 && !isDraftAttachmentPending(id);
}
