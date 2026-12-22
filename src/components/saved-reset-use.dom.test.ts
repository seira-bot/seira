// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CODEX_USAGE_LIMIT_REACHED } from "../../shared/codex-usage-limit";
import { failedTurnTool } from "../../shared/failed-turn";
import type { EngineLimit } from "../../shared/limit-reset";
import type { InstanceInfo } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ admin: true as boolean | null, dispatch: vi.fn(), state: {} as Record<string, unknown>, api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => fixture, api: fixture.api,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));

const limits = await import("@/lib/limit-resets");
const { UsageRows } = await import("./EngineUsage");
const { FailedTurnRow } = await import("./FailedTurnRow");
const { LimitReachedSettings } = await import("./LimitReachedSettings");

const RESET = Date.now() + 3 * 3_600_000;
const codex = (extra: Partial<EngineLimit> = {}): EngineLimit => ({ engine: "codex", name: "Codex", driver: "codex", window: "5-hour", usedPercent: 100, resetsAt: RESET, blocked: true, savedResets: { available: 2, nextExpiresAt: null }, ...extra });
const known = (limit: EngineLimit) => ({ checkedAt: Date.now(), engines: [limit] });
let host: HTMLElement;
let root: Root;
const mount = async (element: ReactElement) => { await act(async () => { root.render(element); }); };
const button = (label: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
const press = async (label: string) => { await act(async () => { button(label)!.click(); }); };
const answer = (used: unknown, limit = codex()) => fixture.api.mockImplementation(async (path: string) => path.endsWith("/use-saved") ? { ...used as object, limits: known(limit) } : known(limit));
const spends = () => fixture.api.mock.calls.filter(([path]) => path === "/api/limit-resets/use-saved").map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  fixture.admin = true;
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  fixture.state = { bots: [], routines: [], groups: [], config: { continueAfterLimit: { enabled: true }, savedCodexResets: { enabled: false } }, instances: [{ instanceId: "codex", driverKind: "codex" }] };
  answer({ outcome: "reset", left: 1, continued: true });
  limits.rememberLimits(known(codex()));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("Use one, in the usage card", () => {
  it("asks once, in place, and says it can't be undone before it uses one", async () => {
    await mount(createElement(UsageRows, { limit: codex() }));
    await press("Use one");
    expect(host.textContent).toContain("Can't be undone.");
    await press("Cancel");
    expect(spends()).toEqual([]);
    await press("Use one");
    await press("Use 1 reset");
    expect(spends()).toEqual([{ engine: "codex" }]);
  });

  it("shows only to the owner or an admin, on a Codex account at its limit with one saved", async () => {
    const shown = async (limit: EngineLimit, admin: boolean | null = true) => { fixture.admin = admin; await mount(createElement(UsageRows, { limit })); return button("Use one") !== undefined; };
    expect(await shown(codex())).toBe(true);
    expect(await shown(codex(), false)).toBe(false);
    expect(await shown(codex(), null)).toBe(false);
    expect(await shown(codex({ blocked: false, usedPercent: 60 }))).toBe(false);
    expect(await shown(codex({ savedResets: { available: 0, nextExpiresAt: null } }))).toBe(false);
    expect(await shown(codex({ savedResets: undefined }))).toBe(false);
    expect(await shown(codex({ engine: "claude", driver: "claude" }))).toBe(false);
  });

  it("says why none was used", async () => {
    for (const [outcome, line] of [["unsure", "Codex didn't confirm the reset."], ["notAtLimit", "This limit is already over."], ["noCredit", "No saved reset is left."]] as const) {
      answer({ outcome });
      await mount(createElement(UsageRows, { limit: codex() }));
      await press("Use one");
      await press("Use 1 reset");
      expect(host.querySelector("[role=status]")?.textContent).toContain(line);
    }
  });
});

describe("Use 1 saved reset, below a stopped turn", () => {
  const row = (onRetry?: () => void) => createElement(FailedTurnRow, {
    tool: failedTurnTool(`${CODEX_USAGE_LIMIT_REACHED} This is OpenAI's limit, not your Seira plan.`, { limitResetsAt: RESET }), engine: { instanceId: "codex", driverKind: "codex", displayName: "Codex" } as InstanceInfo,
    botId: "wren", threadId: "t-1", messageAt: Date.now(), ...(onRetry ? { onRetry } : {}),
  });

  it("names the conversation, and tries again itself only when the server could not carry it on", async () => {
    const onRetry = vi.fn();
    await mount(row(onRetry));
    await press("Use 1 saved reset (2 left)");
    await press("Use 1 reset");
    expect(spends()).toEqual([{ engine: "codex", botId: "wren", threadId: "t-1" }]);
    expect(onRetry).not.toHaveBeenCalled();
    answer({ outcome: "reset", left: 0, continued: false });
    await press("Use 1 saved reset (2 left)");
    await press("Use 1 reset");
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("is only on the newest stop", async () => {
    await mount(row());
    expect(host.textContent).not.toContain("saved reset");
  });
});

describe("the setting", () => {
  const toggle = () => host.querySelector<HTMLButtonElement>("#use-saved-resets");
  const put = () => fixture.api.mock.calls.filter(([path]) => path === "/api/config").map(([, init]) => JSON.parse(init.body));

  it("is off until the owner turns it on, and offers how many to keep only then", async () => {
    await mount(createElement(LimitReachedSettings));
    expect(toggle()!.getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).not.toContain("Always keep");
    await act(async () => { toggle()!.click(); });
    expect(put()).toEqual([{ savedCodexResets: { enabled: true } }]);
  });

  it("changes how many always stay", async () => {
    fixture.state.config = { continueAfterLimit: { enabled: true }, savedCodexResets: { enabled: true } };
    await mount(createElement(LimitReachedSettings));
    expect(host.querySelector("[role=radio][aria-checked=true]")?.textContent).toBe("0");
    await press("2");
    expect(put()).toEqual([{ savedCodexResets: { enabled: true, keep: 2 } }]);
  });

  it("says why a change was not saved", async () => {
    fixture.api.mockRejectedValueOnce(new Error("Only an admin can change this."));
    await mount(createElement(LimitReachedSettings));
    await act(async () => { toggle()!.click(); });
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Only an admin can change this.");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("stays away without Codex, and on a server that does not have it", async () => {
    fixture.state.instances = [{ instanceId: "claude", driverKind: "claudeAgent" }];
    await mount(createElement(LimitReachedSettings));
    expect(toggle()).toBeNull();
    fixture.state = { ...fixture.state, instances: [{ instanceId: "codex", driverKind: "codex" }], config: {} };
    await mount(createElement(LimitReachedSettings));
    expect(toggle()).toBeNull();
  });
});
