// Which human checks still wait for a person. Cloudflare Turnstile keeps its frame on the page after it passed, and an
// invisible widget has one that nobody can click; only a visible widget without its token needs somebody.
import { type HumanCheck, humanChecksIn } from "./health.ts";
import { valueInWorld } from "./evaluate.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";

const POLL_MS = 250;
/** Turnstile draws its smallest widget at 150x140 CSS pixels, and an invisible one at 0x0 or 1x1. */
const VISIBLE_PX = 20;

/** Counted in the page, so no token leaves it. */
const PASSED_WIDGETS = `Array.from(document.querySelectorAll('input[name="cf-turnstile-response"]')).filter((input) => input.value !== "").length`;

const isTurnstile = (frame: FrameRecord) => humanChecksIn([frame])[0]?.kind === "Cloudflare Turnstile";

async function visible(frames: FrameTree, frame: FrameRecord): Promise<boolean> {
  const parent = frame.parentId === null ? undefined : frames.get(frame.parentId);
  if (!parent) return true;
  try {
    const { backendNodeId } = await parent.session.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: frame.id });
    const { model } = await parent.session.send<{ model: { width: number; height: number } }>("DOM.getBoxModel", { backendNodeId });
    return model.width >= VISIBLE_PX && model.height >= VISIBLE_PX;
  } catch (error) {
    return !/could not compute box model/iu.test(error instanceof Error ? error.message : String(error));
  }
}

async function turnstileWaits(frames: FrameTree): Promise<boolean> {
  const widgets = new Map<string | null, number>();
  for (const frame of frames.all().filter(isTurnstile)) {
    if (await visible(frames, frame)) widgets.set(frame.parentId, (widgets.get(frame.parentId) ?? 0) + 1);
  }
  for (const [parentId, count] of widgets) {
    const passed = parentId === null ? 0 : await valueInWorld<number>(frames, parentId, PASSED_WIDGETS).catch(() => 0);
    if (passed < count) return true;
  }
  return false;
}

/** The checks on the page that a person has to answer. A Turnstile widget gets `waitMs` to pass on its own first. */
export async function openHumanChecks(frames: FrameTree, waitMs: number): Promise<HumanCheck[]> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const checks = humanChecksIn(frames.all());
    if (!checks.some((check) => check.kind === "Cloudflare Turnstile")) return checks;
    const left = Math.max(deadline - Date.now(), POLL_MS);
    let timer: NodeJS.Timeout | undefined;
    const waits = await Promise.race([
      turnstileWaits(frames),
      new Promise<true>((resolve) => { timer = setTimeout(resolve, left, true); }),
    ]).finally(() => clearTimeout(timer));
    if (!waits) return checks.filter((check) => check.kind !== "Cloudflare Turnstile");
    if (Date.now() + POLL_MS > deadline) return checks;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
