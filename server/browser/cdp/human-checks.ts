// Which human checks still wait for a person. Cloudflare Turnstile keeps its frame on the page after it passed, and an
// invisible widget has one that nobody can click; only a visible widget without its token needs somebody.
import { callOnNode } from "./evaluate.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import { type HumanCheck, humanChecksIn } from "./health.ts";

const POLL_MS = 250;
/** How long one look at the widgets may take on a slow page. */
const PROBE_MS = 1_000;
const TURNSTILE: HumanCheck["kind"] = "Cloudflare Turnstile";

/**
 * Called on a widget's iframe, so no token leaves the page. Turnstile keeps the token in an input named after its
 * frame's id, outside the closed shadow root that holds the frame, and draws an invisible widget at 1x1 or less. The
 * smallest visible one is 150 CSS pixels wide.
 */
export const WIDGET_WAITS = `function () {
  const box = this.getBoundingClientRect();
  if (box.width < 20 || box.height < 20) return false;
  for (let root = this.getRootNode(); root; root = root.host ? root.host.getRootNode() : null) {
    const token = root.getElementById ? root.getElementById(this.id + "_response") : null;
    if (token && token.value) return false;
  }
  return true;
}`;

/** A widget that cannot be asked counts as waiting: a check named for nothing is better than one kept quiet. */
async function waits(frames: FrameTree, frame: FrameRecord): Promise<boolean> {
  const parent = frame.parentId === null ? undefined : frames.get(frame.parentId);
  if (!parent) return true;
  try {
    const { backendNodeId } = await parent.session.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: frame.id });
    return await callOnNode<boolean>(frames, { frameId: parent.id, session: parent.session, backendNodeId }, WIDGET_WAITS);
  } catch {
    return true;
  }
}

/**
 * The checks on the page that a person has to answer. A Turnstile widget gets `waitMs` to pass on its own first; null
 * when `stopped` ended that wait before it was known.
 */
export async function openHumanChecks(frames: FrameTree, waitMs: number, stopped: () => boolean): Promise<HumanCheck[] | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (stopped()) return null;
    const checks = humanChecksIn(frames.all());
    const widgets = frames.all().filter((frame) => humanChecksIn([frame])[0]?.kind === TURNSTILE);
    if (!widgets.length) return checks;
    let timer: NodeJS.Timeout | undefined;
    const waiting = await Promise.race([
      Promise.all(widgets.map((widget) => waits(frames, widget))).then((answers) => answers.some(Boolean)),
      new Promise<true>((resolve) => { timer = setTimeout(resolve, Math.max(POLL_MS, Math.min(PROBE_MS, deadline - Date.now())), true); }),
    ]).finally(() => clearTimeout(timer));
    if (!waiting) return checks.filter((check) => check.kind !== TURNSTILE);
    if (Date.now() + POLL_MS > deadline) return stopped() ? null : checks;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
