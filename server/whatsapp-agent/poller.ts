import { WaAgentError } from "./client.ts";
import type { WaAgentClient, WaInboundMessage } from "./client.ts";
import type { WhatsAppAgentState, WhatsAppAgentStore } from "./store.ts";

export const WHATSAPP_POLL_TIMEOUT_S = 25;

const POLL_LIMIT = 50;
const CONFLICT_WAIT_MS = 2_000;
const CONFLICTS_BEFORE_STOP = 3;
const FAILURES_BEFORE_UNREACHABLE = 3;
const BACKOFF_MAX_S = 60;
const OFFSET_PATTERN = /^[1-9][0-9]*$/;
const OLD_MESSAGE_MARGIN_MS = 60_000;

export interface WhatsAppAgentPollerDeps {
  botId: string;
  client: Pick<WaAgentClient, "pollUpdates">;
  store: Pick<WhatsAppAgentStore, "get" | "patch">;
  /**
   * One batch's messages, in order. True when each is answered, or accepted with its reply in the saved state; false
   * when the batch must come again. A throw counts as false. The offset moves only after true.
   */
  onMessages(messages: WaInboundMessage[]): Promise<boolean>;
  /** Runs after the store holds the new state. */
  onState?(state: WhatsAppAgentState): void;
  /** Runs after each poll that WhatsApp answered, before its messages are handed on: the key works. */
  onPolled?(): void;
  /** Runs when WhatsApp refuses the key, whether or not the new state could be saved. */
  onKeyRejected?(): void;
  /** Resolves early, without a throw, when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  /** Never gets a key, an id, an offset or a text. */
  log?: (line: string) => void;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

export function createWhatsAppAgentPoller(deps: WhatsAppAgentPollerDeps): {
  start(): void;
  stop(): Promise<void>;
  wake(): void;
  running(): boolean;
} {
  const { botId, client, store, onMessages, onState, onPolled, onKeyRejected } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const log = deps.log ?? (() => undefined);

  let loop: Promise<void> | null = null;
  let stopController: AbortController | null = null;
  let wakeController: AbortController | null = null;

  function setState(state: WhatsAppAgentState): void {
    if (store.get(botId)?.state === state) return;
    try {
      if (!store.patch(botId, { state })) return;
    } catch {
      log("whatsapp agent: the saved state could not be written");
      return;
    }
    onState?.(state);
  }

  async function wait(ms: number, stopSignal: AbortSignal): Promise<void> {
    const wake = new AbortController();
    wakeController = wake;
    try {
      await sleep(ms, AbortSignal.any([stopSignal, wake.signal]));
    } finally {
      if (wakeController === wake) wakeController = null;
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    let conflicts = 0;
    let holds = 0;
    let proven = false;
    let before: WhatsAppAgentState | null = null;

    while (!signal.aborted) {
      const record = store.get(botId);
      if (!record) return;
      const offset = record.offset !== undefined && OFFSET_PATTERN.test(record.offset) ? record.offset : undefined;

      let updates;
      try {
        // The first answer proves the key and frees owed replies, so it does not wait for new messages.
        updates = await client.pollUpdates({ ...(offset !== undefined ? { offset } : { fromStart: true }), timeout: proven ? WHATSAPP_POLL_TIMEOUT_S : 0, limit: POLL_LIMIT, signal });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof WaAgentError && error.kind === "key_rejected") {
          setState("key_rejected");
          onKeyRejected?.();
          return;
        }
        if (error instanceof WaAgentError && error.kind === "used_elsewhere") {
          conflicts += 1;
          if (conflicts >= CONFLICTS_BEFORE_STOP) {
            setState("used_elsewhere");
            return;
          }
          await wait(CONFLICT_WAIT_MS, signal);
          continue;
        }
        conflicts = 0;
        failures += 1;
        if (failures >= FAILURES_BEFORE_UNREACHABLE) {
          const current = store.get(botId)?.state;
          if (current !== undefined && current !== "unreachable") {
            before = current;
            setState("unreachable");
          }
        }
        await wait(Math.min(BACKOFF_MAX_S, 2 ** failures) * 1000 * (0.8 + 0.4 * random()), signal);
        continue;
      }

      failures = 0;
      conflicts = 0;
      proven = true;
      onPolled?.();
      const current = store.get(botId);
      if (current?.state === "unreachable") {
        setState(before ?? (current.creatorId ? "connected" : "waiting_first_message"));
      }
      before = null;

      const cutoff = record.connectedAt - OLD_MESSAGE_MARGIN_MS;
      const fresh = updates.messages.filter((message) => {
        const sent = Number(message.timestamp);
        return !(message.timestamp !== undefined && Number.isFinite(sent) && sent * 1000 < cutoff);
      });
      if (fresh.length > 0) {
        let handled = false;
        try {
          handled = await onMessages(fresh);
        } catch {
          log("whatsapp agent: a batch of messages could not be handled");
        }
        if (signal.aborted) return;
        if (!handled) {
          holds += 1;
          await wait(Math.min(BACKOFF_MAX_S, 2 ** (holds - 1)) * 1000 * (0.8 + 0.4 * random()), signal);
          continue;
        }
      }
      holds = 0;
      if (signal.aborted) return;
      if (updates.nextOffset !== null) {
        try {
          store.patch(botId, { offset: updates.nextOffset });
        } catch {
          log("whatsapp agent: the saved state could not be written");
          failures += 1;
          await wait(Math.min(BACKOFF_MAX_S, 2 ** failures) * 1000 * (0.8 + 0.4 * random()), signal);
        }
      }
    }
  }

  return {
    start() {
      if (loop) return;
      const controller = new AbortController();
      stopController = controller;
      const ended = run(controller.signal)
        .catch(() => log("whatsapp agent: the poller stopped after an error"))
        .finally(() => {
          if (loop === ended) {
            loop = null;
            stopController = null;
            wakeController = null;
          }
        });
      loop = ended;
    },

    async stop() {
      const ended = loop;
      stopController?.abort();
      if (ended) await ended;
    },

    wake() {
      wakeController?.abort();
    },

    running() {
      return loop !== null;
    },
  };
}
