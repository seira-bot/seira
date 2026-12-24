import { api } from "@/state/store";
import { activeLocale, documentLanguage, t } from "@/lib/i18n";
import { namesLocale } from "@/lib/clock-time";
import { en, type LocaleKey } from "@/locales";
import { toolStepLabel } from "@/lib/tool-step-label";
import { formatUsd, hasFiniteCost, usdText } from "@/lib/usage";
import type {
  TraceDetail, TraceGroup, TraceList, TraceNode, TraceRootSummary, TraceStep, TraceTokens, TraceTool, TraceTurn,
} from "../../shared/usage-trace.ts";
import type { UsageActivity } from "../../shared/usage-activity.ts";
import type { AnnoyanceCheckState, AnnoyanceQuote, AnnoyanceView } from "../../shared/usage-annoyance.ts";
import type { RunReviewSettings, UsageFlags } from "../../shared/usage-flags.ts";
import type { PlanHistory } from "../../shared/plan-usage-history.ts";

export type UsagePeriod = "today" | "week" | "month" | "lastMonth" | "days30";
export const USAGE_PERIODS: readonly UsagePeriod[] = ["today", "week", "month", "lastMonth", "days30"];

const DAY_MS = 24 * 60 * 60_000;
const day = (date: Date) => date.toISOString().slice(0, 10);

export function usagePeriodRange(period: UsagePeriod, now = new Date()): { from: string; to: string } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  if (period === "today") return { from: day(now), to: day(now) };
  if (period === "week") return { from: day(new Date(now.getTime() - 6 * DAY_MS)), to: day(now) };
  if (period === "month") return { from: day(new Date(Date.UTC(year, month, 1))), to: day(now) };
  if (period === "lastMonth") return { from: day(new Date(Date.UTC(year, month - 1, 1))), to: day(new Date(Date.UTC(year, month, 0))) };
  return { from: day(new Date(now.getTime() - 29 * DAY_MS)), to: day(now) };
}

/** Every UTC day of a range, oldest first, as the `YYYY-MM-DD` keys the usage summary groups days by. */
export function rangeDays(range: { from: string; to: string }): string[] {
  const start = Date.parse(`${range.from}T00:00:00Z`);
  const end = Date.parse(`${range.to}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const days: string[] = [];
  for (let at = start; at <= end; at += DAY_MS) days.push(day(new Date(at)));
  return days;
}

/** The same number of days right before a range. */
export function previousRange(range: { from: string; to: string }): { from: string; to: string } {
  const length = Math.max(1, rangeDays(range).length);
  const start = Date.parse(`${range.from}T00:00:00Z`);
  return { from: day(new Date(start - length * DAY_MS)), to: day(new Date(start - DAY_MS)) };
}

export type UsageChange = { kind: "more"; percent: number } | { kind: "less"; percent: number } | { kind: "same" } | { kind: "new" };

/** How a total moved from the period before; null when neither period has any. */
export function usageChange(now: number, before: number): UsageChange | null {
  if (!(now > 0) && !(before > 0)) return null;
  if (!(before > 0)) return { kind: "new" };
  const percent = Math.round((Math.abs(now - before) / before) * 100);
  if (percent === 0) return { kind: "same" };
  return now > before ? { kind: "more", percent } : { kind: "less", percent };
}

/** A cost as the trace prints it: a sliver of a cent reads "<$0.001", never "$0.000". */
export function formatCost(usd: number | null | undefined): string {
  if (!hasFiniteCost(usd)) return "—";
  return usd > 0 && usd < 0.001 ? `<${usdText(0.001, 3)}` : formatUsd(usd);
}

export function usageExportHref(range: { from: string; to: string }): string {
  return `/api/usage.csv?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
}

/** The period's days, busiest time and insights, with weekdays and hours in this browser's time zone. */
export function fetchActivity(range: { from: string; to: string }): Promise<UsageActivity> {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return api(`/api/usage/activity?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}&tz=${encodeURIComponent(zone)}`);
}

/** The period's runs that fixed rules flag, against each bot's usual run. */
export function fetchFlags(range: { from: string; to: string }): Promise<UsageFlags> {
  return api(`/api/usage/flags?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`);
}

/** How often the owner's messages sound annoyed, per bot and model; it rejects for anyone else. */
export function fetchAnnoyance(range: { from: string; to: string }): Promise<AnnoyanceView> {
  return api(`/api/usage/annoyance?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`);
}

/** Whether the decision model can check annoyed messages, and how the last check went; it rejects for anyone but the owner. */
export function fetchAnnoyanceCheck(): Promise<AnnoyanceCheckState> {
  return api("/api/usage/annoyance/check");
}

/** What a check would send and cost; it sends no message. Null when no message is left to check. */
export async function quoteAnnoyanceCheck(range: { from: string; to: string }): Promise<AnnoyanceQuote | null> {
  const answer: { quote: AnnoyanceQuote | null } = await api("/api/usage/annoyance/quote", { method: "POST", body: JSON.stringify({ from: range.from, to: range.to }) });
  return answer.quote;
}

export function startAnnoyanceCheck(quote: string): Promise<AnnoyanceCheckState> {
  return api("/api/usage/annoyance/check", { method: "POST", body: JSON.stringify({ quote }) });
}

export function stopAnnoyanceCheck(): Promise<AnnoyanceCheckState> {
  return api("/api/usage/annoyance/check", { method: "DELETE" });
}

/** The owner's "Review wasteful runs"; it rejects for anyone else. */
export function fetchRunReview(): Promise<RunReviewSettings> {
  return api("/api/usage/review");
}

export function saveRunReview(patch: Partial<RunReviewSettings>): Promise<RunReviewSettings> {
  return api("/api/usage/review", { method: "PUT", body: JSON.stringify(patch) });
}

/** The 51 full weeks before this one and this week so far, as the year view shows them: Sunday to Saturday columns. */
export function yearRange(now = new Date()): { from: string; to: string } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const sunday = today - new Date(today).getUTCDay() * DAY_MS;
  return { from: day(new Date(sunday - 51 * 7 * DAY_MS)), to: day(new Date(today)) };
}

/** The weeks plan usage history keeps: ninety days back from today. */
export function planHistoryRange(now = new Date()): { from: string; to: string } {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return { from: day(new Date(today - 90 * DAY_MS)), to: day(new Date(today)) };
}

export function fetchPlanHistory(range = planHistoryRange()): Promise<PlanHistory> {
  return api(`/api/plan-usage/history?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`);
}

export function fetchTraces(range: { from: string; to: string }, offset = 0): Promise<TraceList> {
  return api(`/api/usage/traces?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}&offset=${offset}&limit=50`);
}

export function fetchTrace(id: string, at?: number): Promise<TraceDetail> {
  return api(`/api/usage/traces/${encodeURIComponent(id)}${at ? `?at=${Math.round(at)}` : ""}`);
}

type TimeUnit = "millisecond" | "second" | "minute" | "hour";
const unitFormats = new Map<string, Intl.NumberFormat>();
const unit = (value: number, name: TimeUnit, digits = 0): string => {
  const id = `${namesLocale()} ${name} ${digits}`;
  if (!unitFormats.has(id)) unitFormats.set(id, new Intl.NumberFormat(namesLocale(), { style: "unit", unit: name, unitDisplay: "narrow", maximumFractionDigits: digits, useGrouping: false }));
  return unitFormats.get(id)!.format(value).replaceAll(" ", "\u00a0");
};
const pair = (big: number, bigUnit: TimeUnit, small: number, smallUnit: TimeUnit) =>
  small ? `${unit(big, bigUnit)}${activeLocale() === "en" ? " " : "\u00a0"}${unit(small, smallUnit)}` : unit(big, bigUnit);

/** "450ms", "6.9s", "51s", "1m 40s", "2h 5m": rounded before the unit is picked. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1_000) return unit(Math.round(ms), "millisecond");
  const tenths = Math.round(ms / 100);
  if (tenths < 100) return unit(tenths / 10, "second", 1);
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return unit(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return pair(minutes, "minute", seconds % 60, "second");
  const hours = Math.floor(minutes / 60);
  return pair(hours, "hour", minutes % 60, "minute");
}

const STEPS_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_200_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000];

/** A time axis that ends on a round tick past `spanMs`, with three to five ticks. */
export function timeAxis(spanMs: number): { max: number; ticks: number[] } {
  const paddedSpan = Math.max(spanMs, 1_000) * 1.08;
  const step = STEPS_MS.find((candidate) => paddedSpan / candidate <= 4) ?? Math.ceil(paddedSpan / 4 / 3_600_000) * 3_600_000;
  const max = Math.ceil(paddedSpan / step) * step;
  const ticks: number[] = [];
  for (let tick = 0; tick <= max; tick += step) ticks.push(tick);
  return { max, ticks };
}

export function formatTick(ms: number): string {
  if (ms < 60_000) return unit(Math.round(ms / 1_000), "second");
  if (ms < 3_600_000) return pair(Math.floor(ms / 60_000), "minute", Math.round((ms % 60_000) / 1_000), "second");
  return pair(Math.floor(ms / 3_600_000), "hour", Math.round((ms % 3_600_000) / 60_000), "minute");
}

/** Where a node sits on the axis: a turn spans everything under it. */
export function extentOf(node: TraceNode, now: number): { start: number; end: number } {
  const own = { start: node.startedAt, end: node.running ? now : node.endedAt ?? node.startedAt };
  if (node.kind !== "turn" && node.kind !== "group") return own;
  for (const child of node.children) {
    const inner = extentOf(child, now);
    own.start = Math.min(own.start, inner.start);
    own.end = Math.max(own.end, inner.end);
  }
  return own;
}

/** A turn's cost includes every turn under it; a group or a tool has none of its own. */
export function costOf(node: TraceNode): number | null {
  if (node.kind === "step") return node.costUsd ?? null;
  if (node.kind !== "turn") return null;
  let total = node.costUsd;
  for (const child of node.children) {
    if (child.kind !== "turn") continue;
    const inner = costOf(child);
    if (inner !== null) total = (total ?? 0) + inner;
  }
  return total;
}

export function tokensOf(node: TraceNode): TraceTokens | null {
  if (node.kind === "turn") return node.tokens;
  if (node.kind === "step") return node.tokens ?? null;
  return null;
}

const ACTION_PREFIX = /^(?:mcp__.+?__|[a-z][a-z0-9_-]{0,31}__)?(?:agent_browser_|browser_|computer_)?/i;
const sentence = (words: string) => words ? words[0]!.toLocaleUpperCase() + words.slice(1) : words;

const ACTIONS: Record<string, LocaleKey> = {
  "open": "trace.action.open",
  "click": "trace.action.click",
  "double click": "trace.action.doubleClick",
  "right click": "trace.action.rightClick",
  "snapshot": "trace.action.snapshot",
  "eval": "trace.action.eval",
  "status": "trace.action.status",
  "fill": "trace.action.fill",
  "tabs": "trace.action.tabs",
  "get url": "trace.action.getUrl",
  "open url": "trace.action.openUrl",
  "read": "trace.action.read",
  "close": "trace.action.close",
  "screenshot": "trace.action.screenshot",
  "navigate": "trace.action.navigate",
  "wait": "trace.action.wait",
  "wait for": "trace.action.waitFor",
  "wait for text": "trace.action.waitForText",
  "wait for load": "trace.action.waitForLoad",
  "type": "trace.action.type",
  "type text": "trace.action.typeText",
  "scroll": "trace.action.scroll",
  "press": "trace.action.press",
  "key": "trace.action.key",
  "key press": "trace.action.keyPress",
  "get text": "trace.action.getText",
  "get title": "trace.action.getTitle",
  "check": "trace.action.check",
  "uncheck": "trace.action.uncheck",
  "select": "trace.action.select",
  "select option": "trace.action.selectOption",
  "dialog": "trace.action.dialog",
  "upload": "trace.action.upload",
  "tab new": "trace.action.tabNew",
  "tab list": "trace.action.tabList",
  "tab switch": "trace.action.tabSwitch",
  "tab close": "trace.action.tabClose",
  "hover": "trace.action.hover",
  "back": "trace.action.back",
  "forward": "trace.action.forward",
  "reload": "trace.action.reload",
  "drag": "trace.action.drag",
  "move": "trace.action.move",
  "tap": "trace.action.tap",
  "swipe": "trace.action.swipe",
};

/** What a tool did, in words: a browser or computer step names its action, other tools their kind. */
export function toolLabel(tool: Pick<TraceTool, "name" | "icon">): string {
  if (tool.icon === "browser" || tool.icon === "computer" || tool.icon === "phone") {
    const action = tool.name.replace(ACTION_PREFIX, "").replace(/[_-]+/g, " ").trim().toLowerCase();
    if (Object.hasOwn(ACTIONS, action)) return t(ACTIONS[action]!);
    if (action) return sentence(action);
  }
  const step = toolStepLabel({ name: tool.name, summary: undefined });
  const agents = /^mcp__agents__([a-z0-9_]+)$/.exec(tool.name)?.[1];
  if (!agents || step !== sentence(agents.replace(/_+/g, " "))) return step;
  const key = `activity.tool.team.${agents.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())}`;
  return Object.hasOwn(en, key) ? t(key as LocaleKey) : step;
}

export function groupLabel(group: Pick<TraceGroup, "icon" | "count" | "name" | "app" | "server">, appName?: string): string {
  const count = String(group.count);
  switch (group.icon) {
    case "browser": return t("trace.group.browser", { count });
    case "computer": return t("trace.group.computer", { count });
    case "phone": return t("trace.group.phone", { count });
    case "terminal": return t("trace.group.terminal", { count });
    case "files": return t("trace.group.files", { count });
    case "search": return t("trace.group.search", { count });
    case "web": return t("trace.group.web", { count });
    case "app": return t("trace.group.app", { app: appName ?? group.app ?? toolStepLabel({ name: group.name, summary: undefined }), count });
    case "mcp": return t("trace.group.app", { app: group.server ?? group.name, count });
    default: return t("trace.group.other", { tool: toolStepLabel({ name: group.name, summary: undefined }), count });
  }
}

export interface TraceRow {
  node: TraceNode;
  depth: number;
  expandable: boolean;
  open: boolean;
  start: number;
  end: number;
  durationMs: number;
  costUsd: number | null;
}

/** Turns start open and groups closed; `toggled` flips either. */
export function traceRows(turns: readonly TraceTurn[], toggled: ReadonlySet<string>, now: number): TraceRow[] {
  const rows: TraceRow[] = [];
  const visit = (node: TraceNode, depth: number) => {
    const extent = extentOf(node, now);
    const expandable = (node.kind === "turn" || node.kind === "group") && node.children.length > 0;
    const open = expandable && (node.kind === "turn" ? !toggled.has(node.id) : toggled.has(node.id));
    rows.push({ node, depth, expandable, open, start: extent.start, end: extent.end, durationMs: extent.end - extent.start, costUsd: costOf(node) });
    if (open && (node.kind === "turn" || node.kind === "group")) for (const child of node.children) visit(child, depth + 1);
  };
  for (const turn of turns) visit(turn, 0);
  return rows;
}

/** The slowest and the most expensive span below the root, once there are enough spans to compare. */
export function traceBadges(turns: readonly TraceTurn[], now: number): { slowest?: string; costliest?: string } {
  const all: Array<{ node: TraceNode; ms: number; cost: number | null }> = [];
  const visit = (node: TraceNode, depth: number) => {
    if (depth > 0 && (node.kind !== "turn" || node.timed)) {
      const extent = extentOf(node, now);
      all.push({ node, ms: extent.end - extent.start, cost: node.kind === "step" ? node.costUsd ?? null : null });
    }
    if (node.kind === "turn" || node.kind === "group") for (const child of node.children) visit(child, depth + 1);
  };
  for (const turn of turns) visit(turn, 0);
  if (all.length < 3) return {};
  const leaves = all.filter((entry) => entry.node.kind === "step" || entry.node.kind === "tool");
  const slowest = leaves.reduce<(typeof all)[number] | undefined>((best, entry) => entry.ms > (best?.ms ?? 0) ? entry : best, undefined);
  const costliest = all.reduce<(typeof all)[number] | undefined>((best, entry) => (entry.cost ?? 0) > (best?.cost ?? 0) ? entry : best, undefined);
  return { ...(slowest ? { slowest: slowest.node.id } : {}), ...(costliest ? { costliest: costliest.node.id } : {}) };
}

/** A run's failed tool calls in the order they ran: what each did, and its error as the trace keeps it. */
export function failedTools(turns: readonly TraceTurn[]): Array<{ label: string; error?: string }> {
  const failed: Array<{ label: string; error?: string }> = [];
  const visit = (node: TraceNode) => {
    if (node.kind === "tool" && node.status === "error") failed.push({ label: toolLabel(node), ...(node.error ? { error: node.error } : {}) });
    if (node.kind === "turn" || node.kind === "group") node.children.forEach(visit);
  };
  turns.forEach(visit);
  return failed;
}

export function threadsOf(turns: readonly TraceTurn[]): Set<string> {
  const threads = new Set<string>();
  const visit = (node: TraceNode) => {
    if (node.kind === "turn") {
      threads.add(node.threadId);
      node.children.forEach(visit);
    }
  };
  turns.forEach(visit);
  return threads;
}

export function isStep(node: TraceNode): node is TraceStep {
  return node.kind === "step";
}

type NamedBot = { id: string; name: string };

/** Usage rows keep the name a bot had when they were booked; a bot that still exists shows under its current name. */
export function currentBotName(bots: readonly NamedBot[], id: string, booked: string): string {
  return bots.find((bot) => bot.id === id)?.name ?? booked;
}

/** When a run started, as its row shows it: "Dec 16, 9:05 AM". */
export function runStartedLabel(at: number): string {
  return new Date(at).toLocaleString(documentLanguage(activeLocale()), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** A run's title: its own, or "A message to <first bot>" under that bot's current name. */
export function runTitle(root: Pick<TraceRootSummary, "title" | "source" | "bots">, bots: readonly NamedBot[]): string {
  const first = root.bots[0];
  return root.title || t(`trace.source.${root.source}`, { bot: first ? currentBotName(bots, first.id, first.name) : "" });
}
