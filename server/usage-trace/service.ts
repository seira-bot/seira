// Answers the trace routes: the period's roots with totals, and one root's span tree, limited to the threads a viewer may see.
import { FLAG_LIST_MAX, FLAG_RULES, type FlaggedRun, type UsageFlags } from "../../shared/usage-flags.ts";
import type { TraceDetail, TraceList, TraceRootSummary } from "../../shared/usage-trace.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { botUsuals, flagRun, runFacts } from "../usage-flags.ts";
import { ledgerRows } from "./ledger.ts";
import { addTotals, emptyTotals, linkTurns, summarizeRoot, subtree, traceTurn, type LiveBot, type TurnNode } from "./build.ts";
import type { TraceRecorder } from "./recorder.ts";
import { daysBetween, readSpans } from "./spans.ts";

export interface TraceServiceDeps {
  dataDir: string;
  recorder: Pick<TraceRecorder, "liveTurns">;
  liveBot(threadId: string): LiveBot | null;
  messages(threadId: string): readonly Pick<WireMessage, "id" | "role" | "kind" | "text" | "turnId" | "requestMessageId" | "at">[];
  now?: () => number;
}

const DAY_MS = 24 * 60 * 60_000;
const TITLE_MAX = 140;
/** A child or a resumed turn can land days after the turn it belongs to. */
const LINK_SLACK_MS = 3 * DAY_MS;
export const PAGE_MAX = 100;

/** A title as the runs list shows it: one line, at most TITLE_MAX characters. */
export const clipTitle = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
};

export function createTraceService(deps: TraceServiceDeps) {
  const now = deps.now ?? Date.now;

  function titleOf(root: TurnNode): string {
    if (root.trigger?.kind === "routine") return root.trigger.label ?? root.trigger.routineId ?? "";
    const messages = deps.messages(root.threadId);
    const request = root.turnId ? messages.find((message) => message.turnId === root.turnId && message.requestMessageId)?.requestMessageId : undefined;
    const asked = request ? messages.find((message) => message.id === request)
      : messages.findLast((message) => message.role === "user" && message.kind === "text" && message.at <= root.startedAt + 1_000);
    return asked?.text ? clipTitle(asked.text) : "";
  }

  /** Visible roots, newest first, each limited to the turns in threads the viewer may see. */
  async function roots(from: number, to: number, visible: (threadId: string) => boolean): Promise<TurnNode[]> {
    const rows = await ledgerRows(deps.dataDir, from - LINK_SLACK_MS, to + LINK_SLACK_MS);
    const prune = (node: TurnNode) => { node.children = node.children.filter((child) => visible(child.threadId)); node.children.forEach(prune); };
    return linkTurns(rows, deps.recorder.liveTurns(), deps.liveBot)
      .filter((root) => root.startedAt >= from && root.startedAt <= to && visible(root.threadId))
      .map((root) => { prune(root); return root; })
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  async function list(range: { from: Date; to: Date }, page: { offset: number; limit: number }, visible: (threadId: string) => boolean): Promise<TraceList> {
    const found = await roots(range.from.getTime(), range.to.getTime(), visible);
    const totals = emptyTotals();
    const at = now();
    const summaries: TraceRootSummary[] = [];
    found.forEach((root, index) => {
      const inPage = index >= page.offset && index < page.offset + page.limit;
      const summary = summarizeRoot(root, inPage ? titleOf(root) : "", at);
      addTotals(totals, summary);
      if (inPage) summaries.push(summary);
    });
    const next = page.offset + page.limit;
    return { from: range.from.toISOString(), to: range.to.toISOString(), totals, roots: summaries, count: found.length, ...(next < found.length ? { next } : {}) };
  }

  /** The finished runs from `from` that the fixed rules flag, each against its bot's runs in the days up to `to`. */
  async function flaggedRoots(from: number, to: number, visible: (threadId: string) => boolean) {
    const since = to - FLAG_RULES.baselineDays * DAY_MS;
    const at = now();
    const runs = (await roots(Math.min(from, since), to, visible)).map((root) => {
      const summary = summarizeRoot(root, "", at);
      return { root, summary, facts: runFacts(root, summary) };
    });
    const usuals = botUsuals(runs.map((run) => run.facts), since);
    return runs.filter((run) => run.summary.startedAt >= from)
      .map((run) => ({ ...run, flags: flagRun(run.facts, usuals.get(run.facts.botId)) }))
      .filter((run) => run.flags.length);
  }

  const flaggedRun = ({ root, summary, flags }: Awaited<ReturnType<typeof flaggedRoots>>[number]): FlaggedRun => ({
    id: summary.id, title: titleOf(root), threadId: root.threadId, botId: root.botId, botName: root.botName, source: summary.source,
    startedAt: summary.startedAt, durationMs: summary.durationMs, timed: summary.timed, tokens: summary.tokens, costUsd: summary.costUsd, flags,
  });

  /** The period's flagged runs: the most flags first, then the costliest. */
  async function flagged(range: { from: Date; to: Date }, visible: (threadId: string) => boolean): Promise<UsageFlags> {
    const found = (await flaggedRoots(range.from.getTime(), range.to.getTime(), visible))
      .sort((a, b) => b.flags.length - a.flags.length || (b.summary.costUsd ?? 0) - (a.summary.costUsd ?? 0) || b.summary.tokens - a.summary.tokens);
    return { from: range.from.toISOString(), to: range.to.toISOString(), count: found.length, runs: found.slice(0, FLAG_LIST_MAX).map(flaggedRun) };
  }

  /** Every flagged run that started since `since`, oldest first, with the routine that started it, if one did. */
  async function flaggedSince(since: number): Promise<Array<FlaggedRun & { routineId?: string }>> {
    const found = (await flaggedRoots(since, now(), () => true)).sort((a, b) => a.summary.startedAt - b.summary.startedAt);
    return found.map((run) => {
      const routineId = run.root.trigger?.kind === "routine" ? run.root.trigger.routineId : undefined;
      return { ...flaggedRun(run), ...(routineId ? { routineId } : {}) };
    });
  }

  /** The tree of the root holding `id`, which names a root or any turn under one; `around` is when it ran. */
  async function detail(id: string, around: number | null, visible: (threadId: string) => boolean): Promise<TraceDetail | null> {
    const at = now();
    const center = around ?? at;
    const found = await roots(center - LINK_SLACK_MS, Math.min(at, center + DAY_MS), visible);
    const key = id.startsWith("row~") ? `row:${decodeURIComponent(id.slice(4))}` : id.split("~").map(decodeURIComponent).join(":");
    const root = found.find((candidate) => subtree(candidate).some((node) => node.key === key));
    if (!root) return null;
    const nodes = subtree(root);
    const end = Math.max(...nodes.map((node) => node.running ? at : node.endedAt ?? node.startedAt));
    const spans = await readSpans(deps.dataDir, daysBetween(Math.min(...nodes.map((node) => node.startedAt)), end),
      new Set(nodes.filter((node) => node.turnId && !node.liveSpans).map((node) => node.key)));
    return { root: summarizeRoot(root, titleOf(root), at), turns: [traceTurn(root, spans)] };
  }

  return { list, detail, flagged, flaggedSince };
}

export type TraceService = ReturnType<typeof createTraceService>;
