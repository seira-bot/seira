// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { RunReviewSettings } from "../../../shared/usage-flags";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  api,
  useStore: () => ({ state: { bots: [{ id: "b1", name: "Scout" }, { id: "b2", name: "Pepper" }, { id: "b3", name: "Hidden", hidden: true }] }, dispatch: vi.fn() }),
}));
const { RunReviewSection } = await import("./RunReviewSection");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let serving: RunReviewSettings | Error;
let saving: "ok" | "fail";
const puts = () => api.mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === "PUT").map(([, init]) => JSON.parse((init as { body: string }).body));
const show = async () => { await act(async () => { root.render(createElement(RunReviewSection)); }); };
const switchOf = () => host.querySelector<HTMLButtonElement>("[data-run-review-switch]")!;

beforeEach(() => {
  setLocale("en");
  api.mockReset();
  serving = { on: false, writer: null, causes: false };
  saving = "ok";
  api.mockImplementation(async (_path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PUT") {
      if (saving === "fail") throw new Error("disk full");
      serving = { ...(serving as RunReviewSettings), ...JSON.parse(init.body ?? "{}") };
    }
    if (serving instanceof Error) throw serving;
    return serving;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("Run reviews", () => {
  it("is off until the owner turns it on, then picks who writes the review from the visible bots", async () => {
    await show();
    expect(switchOf().getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector("[data-run-review-writer]")).toBeNull();
    expect(host.textContent).toContain("Nothing runs by itself.");

    await act(async () => { switchOf().click(); });
    expect(puts()).toEqual([{ on: true }]);
    const writer = host.querySelector<HTMLSelectElement>("[data-run-review-writer]")!;
    expect(writer.value).toBe("");
    expect([...writer.options].map((option) => option.textContent)).toEqual(["The bot that did the run", "Scout", "Pepper"]);
    await act(async () => { writer.value = "b2"; writer.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(puts()).toEqual([{ on: true }, { writer: "b2" }]);
    expect(host.querySelector<HTMLSelectElement>("[data-run-review-writer]")!.value).toBe("b2");
  });

  it("lets the owner have bots write causes by themselves, and says what that runs", async () => {
    serving = { on: true, writer: null, causes: false };
    await show();
    const causes = () => host.querySelector<HTMLButtonElement>("[data-run-review-causes]")!;
    expect(causes().getAttribute("aria-checked")).toBe("false");
    await act(async () => { causes().click(); });
    expect(puts()).toEqual([{ causes: true }]);
    expect(causes().getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Causes come from the workflow \"Review bot work\"");
    expect(host.textContent).toContain("For this, the bot needs Claude Code, Codex, pi or an API model.");
    expect(host.textContent).not.toContain("Nothing runs by itself.");
    await act(async () => { switchOf().click(); });
    expect(host.querySelector("[data-run-review-causes]"), "hidden while reviews are off").toBeNull();
  });

  it("goes back and says so when a change can't be saved", async () => {
    await show();
    saving = "fail";
    await act(async () => { switchOf().click(); });
    expect(switchOf().getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't save that. Try again.");
  });

  it("stays hidden from anyone but the owner", async () => {
    serving = Object.assign(new Error("Only the owner can do this."), { status: 403 });
    await show();
    expect(host.innerHTML).toBe("");
  });
});
